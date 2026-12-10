#!/usr/bin/env node
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

export const replyJsonKeys = (value = process.env.REPLY_JSON_KEYS ?? '') =>
  value.split(',').map(key => key.trim()).filter(Boolean);

export function replyJsonDecision(text, keys, active = false) {
  if (!keys.length || active) return {};
  try {
    const value = JSON.parse(text);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)
      && keys.every(key => Object.hasOwn(value, key))) return {};
  } catch {}
  return {decision: 'block',
    reason: 'Return only the raw JSON object from the system rules, with no text before or after it.'};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const keys = replyJsonKeys();
  let result = {};
  if (keys.length) {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const agy = process.argv[2] === '--agy';
    const active = agy ? input.continuationActive : input.stop_hook_active;
    if (agy || input.hook_event_name === 'Stop') {
      result = replyJsonDecision(agy ? input.finalModelOutput : input.last_assistant_message, keys, active === true);
    }
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}
