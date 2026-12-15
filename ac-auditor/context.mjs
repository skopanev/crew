// Read the selected criterion's parent and siblings without extending the publication fence.
import path from 'node:path';
import {artifacts, client, settings} from '../planning-joppa/flow-stages.mjs';
import {read, write} from '../planning-joppa/common.mjs';
import {objectRead} from '../planning-joppa/context-reads.mjs';
import {pages} from '../planning-joppa/flow-reads.mjs';
import {closeJoppaClients} from '../lane-launcher/joppa-api.mjs';
import {sourceGapCommands, sourceGapInstructions, sourceGapTags} from '../lane-launcher/source-gap.mjs';

export async function main() {
  const target = artifacts(), config = settings();
  const input = read(path.join(target, 'input.json')), {selected} = input;
  const enabled = sourceGapTags(config);
  if (process.argv[2] === 'source-gap') {
    const judge = read(path.join(target, 'judge.json'));
    if (judge.verdict !== 'SOURCE_GAP' || !enabled || !['true', 'false'].includes(process.env.DRY_RUN))
      throw new Error('Invalid Source gap decision or policy');
    const commands = sourceGapCommands(config, selected, input.claim_revision, judge);
    const proposal = {operations: commands.map(command => ({command})),
      outcome: {status: 'published', reason_code: 'SOURCE_GAP', reason: judge.gap.question}};
    const dry = {operations: [], outcome: {status: 'blocked', reason_code: 'DRY_RUN', reason: 'Source gap preview'}};
    write(path.join(target, 'would-publish.json'), proposal);
    write(path.join(target, config.publication.file), process.env.DRY_RUN === 'true' ? dry : proposal);
    return;
  }
  const parent = selected.document.parent, api = client(config), siblings = [];
  try {
    const requirement = parent ? await objectRead(api, config.workspace, parent) : null;
    if (parent) for await (const row of pages(api, config.workspace, {kind: selected.kind || selected.address.split(':')[0], parent, depth: 1,
      fields: ['title', 'body', 'tags']})) {
      if (row.address !== selected.address) siblings.push({address: row.address, title: row.title ?? null,
        body: row.body ?? null, tags: row.tags ?? null});
    }
    const data = requirement?.document?.data || {};
    write(path.join(target, 'requirement.json'), {...(enabled ? {sourceGap: sourceGapInstructions} : {}), requirement: parent ? {
      address: parent, title: data.title ?? null, body: data.body ?? null} : null, siblings});
  } finally { closeJoppaClients(); }
}

if (import.meta.main) await main();
