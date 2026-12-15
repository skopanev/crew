import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';

export const defaultWorkflow = fileURLToPath(new URL('../lane/workflow.yaml', import.meta.url));

// Medulla mounts the directory of an outside definition read-only and reads its workflow.yaml.
export function validateWorkflow(file = defaultWorkflow) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file) !== 'workflow.yaml') {
    throw new Error('Config needs workflow: an absolute path to a workflow.yaml file');
  }
  let stat;
  try { stat = fs.lstatSync(file); } catch { stat = null; }
  if (!stat?.isFile() || !stat.size) throw new Error(`Workflow file must be a nonempty regular file: ${file}`);
  return file;
}

// The worker passes an empty value for the bundled lane workflow.
export function workflowFile(file = defaultWorkflow) {
  const resolved = fs.realpathSync(validateWorkflow(file));
  return resolved === fs.realpathSync(defaultWorkflow) ? '' : resolved;
}

// Record the selected file bytes, including custom models, prompts and timeouts.
export function workflowDigest(file = defaultWorkflow) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Copy the complete definition, including helpers and their local imports, before Docker mounts it.
export function workflowTreeDigest(directory) {
  const hash = createHash('sha256');
  const ancestors = new Set();
  const walk = folder => {
    const realFolder = fs.realpathSync(folder);
    if (ancestors.has(realFolder)) throw new Error('Workflow definition contains a symlink cycle');
    ancestors.add(realFolder);
    for (const name of fs.readdirSync(folder).sort()) {
      const file = path.join(folder, name);
      const stat = fs.statSync(file);
      hash.update(JSON.stringify([path.relative(directory, file), stat.isDirectory() ? 'directory' : stat.mode & 0o111]) + '\n');
      if (stat.isDirectory()) walk(file);
      else if (stat.isFile()) hash.update(fs.readFileSync(file));
      else throw new Error('Workflow definition contains a special file: ' + file);
    }
    ancestors.delete(realFolder);
  };
  walk(directory);
  return hash.digest('hex');
}
export function snapshotWorkflow(file, folder, runtime, timeoutSeconds) {
  for (let attempt = 1; ; attempt++) {
    try { return snapshotWorkflowOnce(file, folder, runtime, timeoutSeconds); }
    catch (error) {
      if (error.code !== 'WORKFLOW_CHANGED_DURING_SNAPSHOT' || attempt === 3) throw error;
      console.error(`WORKFLOW_CHANGED_DURING_SNAPSHOT: repeat complete copy, attempt ${attempt + 1} of 3`);
    }
  }
}

function snapshotWorkflowOnce(file, folder, runtime, timeoutSeconds) {
  file = fs.realpathSync(validateWorkflow(file));
  let source = path.dirname(file), files = null;
  const git = (...args) => execFileSync('git', ['-C', source, ...args],
    {encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']}).trimEnd();
  try { source = fs.realpathSync(git('rev-parse', '--show-toplevel')); } catch {}
  // Git supplies the project boundary and excludes ignored credentials, dependencies and run history.
  if (fs.existsSync(path.join(source, '.git'))) {
    files = git('ls-files', '--cached', '-z').split('\0').filter(Boolean).sort();
    if (!files.includes(path.relative(source, file))) throw new Error('Commit the workflow before starting a pinned run');
  }
  const storage = runtime ? path.join(runtime, '.medulla', 'definitions', path.basename(folder)) : path.join(folder, 'definition');
  const target = path.join(storage, 'project');
  if (!files && target.startsWith(source + path.sep)) throw new Error('Workflow snapshot must be outside its source definition');
  if (runtime) {
    const exclude = path.resolve(runtime, execFileSync('git', ['-C', runtime, 'rev-parse', '--git-path', 'info/exclude'],
      {encoding: 'utf8', timeout: 30000}).trim());
    const pattern = '/.medulla/definitions/';
    if (!fs.existsSync(exclude) || !fs.readFileSync(exclude, 'utf8').split('\n').includes(pattern)) {
      fs.mkdirSync(path.dirname(exclude), {recursive: true});
      fs.appendFileSync(exclude, '\n' + pattern + '\n');
    }
  }
  const selectedDigest = root => {
    if (!files) return workflowTreeDigest(root);
    const hash = createHash('sha256');
    for (const name of files) {
      const path_ = path.join(root, name), stat = fs.statSync(path_);
      hash.update(JSON.stringify([name, stat.mode & 0o111]) + '\n');
      hash.update(stat.isDirectory() ? workflowTreeDigest(path_) : fs.readFileSync(path_));
    }
    return hash.digest('hex');
  };
  fs.mkdirSync(path.dirname(storage), {recursive: true});
  // Refuse an existing snapshot. Cleanup can remove only this call's new directory.
  fs.mkdirSync(storage, {mode: 0o700});
  try {
    const sourceDigest = selectedDigest(source);
    if (files) {
      for (const name of files) {
        const destination = path.join(target, name);
        fs.mkdirSync(path.dirname(destination), {recursive: true});
        fs.cpSync(path.join(source, name), destination, {recursive: true, dereference: true, errorOnExist: true, force: false});
      }
    } else fs.cpSync(source, target, {recursive: true, dereference: true, errorOnExist: true, force: false});
    const currentFiles = files && git('ls-files', '--cached', '-z').split('\0').filter(Boolean).sort();
    if (JSON.stringify(currentFiles) !== JSON.stringify(files) ||
        selectedDigest(target) !== sourceDigest || selectedDigest(source) !== sourceDigest) {
      throw Object.assign(new Error('WORKFLOW_CHANGED_DURING_SNAPSHOT: retry with one complete definition'),
        {code: 'WORKFLOW_CHANGED_DURING_SNAPSHOT'});
    }
    const pinned = path.join(target, path.relative(source, file));
    if (timeoutSeconds !== undefined && timeoutSeconds !== null) {
      const yaml = fs.readFileSync(pinned, 'utf8');
      if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0 ||
          !/^  CONFIGURED_TIMEOUT_PROTOCOL: ['"]?1['"]?[ \t]*$/m.test(yaml)) throw new Error('Workflow does not support the configured timeout');
      let count = 0;
      const rendered = yaml.replace(/^(timeout:[ \t]*(?:&[\w-]+[ \t]+)?)[0-9]+([ \t]*(?:#.*)?)$/gm,
        (_, prefix, suffix) => { count++; return prefix + timeoutSeconds + suffix; });
      if (count !== 1) throw new Error('Configured workflow timeout needs one top-level integer timeout');
      fs.writeFileSync(pinned, rendered);
    }
    fs.writeFileSync(path.join(storage, 'owner.json'), JSON.stringify({folder: path.resolve(folder)}), {mode: 0o600});
    return {file: pinned, source: file, root: target, sourceDigest, digest: workflowDigest(pinned), treeDigest: workflowTreeDigest(target)};
  } catch (error) {
    fs.rmSync(storage, {recursive: true, force: true});
    throw error;
  }
}

export function validateWorkflowVars(file, values) {
  if (!Object.keys(values).length) return;
  const blocks = fs.readFileSync(validateWorkflow(file), 'utf8').split(/^vars:[ \t]*\r?$/m);
  const block = blocks.length === 2 ? blocks[1].split(/^\S/m)[0] : '';
  const declared = new Set([...block.matchAll(/^  ([A-Z_][A-Z0-9_]*):/gm)].map(match => match[1]));
  for (const key of Object.keys(values)) {
    if (!declared.has(key)) throw new Error(`vars.${key} is not declared in workflow.vars`);
  }
}

// A custom author explicitly declares support for the retained checkout handoff.
export function supportsRetainedCheckout(file = defaultWorkflow) {
  const blocks = fs.readFileSync(file, 'utf8').split(/^vars:[ \t]*\r?$/m);
  const vars = blocks.length === 2 ? blocks[1].split(/^\S/m)[0] : '';
  const declarations = vars.match(/^  RETAINED_CHECKOUT_PROTOCOL:[^\n]*/gm) || [];
  return declarations.length === 1 && /^  RETAINED_CHECKOUT_PROTOCOL:[ \t]+(?:1|'1'|"1")[ \t]*\r?$/.test(declarations[0]);
}

export function supportsOvertimeRecovery(file = defaultWorkflow) {
  const yaml = fs.readFileSync(file, 'utf8');
  const blocks = yaml.split(/^vars:[ \t]*\r?$/m);
  const vars = blocks.length === 2 ? blocks[1].split(/^\S/m)[0] : '';
  return /^  OVERTIME_RECOVERY_PROTOCOL:[ \t]+(?:1|'1'|"1")[ \t]*\r?$/m.test(vars) &&
    yaml.includes('lane/bin/overtime-restore.mjs');
}

export function supportsReadyBranches(file = defaultWorkflow) {
  const yaml = fs.readFileSync(file, 'utf8');
  const blocks = yaml.split(/^vars:[ \t]*\r?$/m);
  const vars = blocks.length === 2 ? blocks[1].split(/^\S/m)[0] : '';
  return /^  READY_BRANCH_PROTOCOL:[ \t]+(?:ready-branch-v1|'ready-branch-v1'|"ready-branch-v1")[ \t]*\r?$/m.test(vars) &&
    yaml.includes('lane/bin/ready-branch.mjs') && /^      READY_BRANCH: prepare_review[ \t]*\r?$/m.test(yaml);
}
