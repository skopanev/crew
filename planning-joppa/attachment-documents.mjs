import path from 'node:path';
import {createHash} from 'node:crypto';
import {unzipSync} from 'fflate';
import {SaxesParser} from 'saxes';
import {require, run} from './common.mjs';

export function docxText(raw) {
  const archive = unzipSync(raw), word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const names = ['word/document.xml', ...Object.keys(archive).filter(name =>
    /^word\/(?:header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/.test(name)).sort()];
  return names.map(name => {
    require(archive[name], 'The document has no ' + name);
    const tokens = [], stack = [], parser = new SaxesParser({xmlns: true});
    parser.on('opentag', tag => {
      const {uri, local: name} = tag;
      stack.push(tag);
      if (uri === word && name === 'tab') tokens.push('\t');
      if (uri === word && ['br', 'cr'].includes(name)) tokens.push('\n');
    });
    const text = value => { const {uri, local: name} = stack.at(-1) ?? {}; if (uri === word && name === 't') tokens.push(value); };
    parser.on('text', text);
    parser.on('cdata', text);
    parser.on('closetag', tag => {
      const {uri, local: name} = tag;
      if (uri === word && ['p', 'tr'].includes(name)) tokens.push('\n');
      stack.pop();
    });
    parser.write(new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(archive[name])).close();
    return tokens.join('');
  }).join('\n');
}

export function documentText(raw, suffix, label) {
  let text;
  try {
    if (suffix === '.pdf') text = run(['pdftotext', '-layout', '-enc', 'UTF-8', '-', '-'], 60, {input: raw});
    else if (suffix === '.docx') text = docxText(raw);
    else text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(raw);
  } catch (error) { throw new Error('SEARCH_UNAVAILABLE: ' + label + ': ' + error.message); }
  require(Boolean(text.trim()), 'SEARCH_UNAVAILABLE: the document has no extractable text');
  return text;
}

export async function readAttachment(api, config, filename) {
  const match = typeof filename === 'string' && /^(source:[A-Za-z0-9_-]+)\/(.+)$/.exec(filename);
  require(match, 'use source:<id>/<file name> for a Source attachment');
  const [, address, name] = match;
  const listed = await api.call('joppa_attachments', {workspace: config.workspace, target: address});
  const file = (listed.files ?? []).find(row => row.name === name && !row.removed);
  require(file, `the Source ${address} has no attachment ${name}`);
  require(typeof file.url === 'string' && file.url.startsWith('https://'), 'SEARCH_UNAVAILABLE: ' + filename + ': no HTTPS download url');
  let url = file.url, raw;
  try {
    const signal = AbortSignal.timeout(60_000);
    for (let redirects = 0; redirects <= 10; redirects++) {
      const response = await fetch(url, {redirect: 'manual', signal});
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        require(location !== null && redirects < 10, 'attachment redirect failed');
        url = new URL(location, url).href;
        require(url.startsWith('https://'), 'redirect to a non-HTTPS url');
        continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error('HTTP ' + response.status); }
      raw = Buffer.from(await response.arrayBuffer());
      break;
    }
  } catch (error) { throw new Error('SEARCH_UNAVAILABLE: ' + filename + ': ' + error.message); }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  require(sha256 === file.hash, 'SEARCH_UNAVAILABLE: ' + filename + ': the downloaded bytes differ from the Joppa hash');
  return {path: filename, route: 'attachment', text: documentText(raw, path.extname(name).toLowerCase(), filename), sha256};
}
