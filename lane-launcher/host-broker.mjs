import fs from 'node:fs';
import path from 'node:path';

const need = (ok, text) => { if (!ok) throw new Error('HOST_BROKER: ' + text); };
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
export function brokerWrapper(settings, {binary, prefix, profiles, checkout, scratch, brokerHome}) {
  if (!settings) return null;
  need(settings && typeof settings === 'object' && !Array.isArray(settings) &&
    Object.keys(settings).every(key => ['launcher', 'engine'].includes(key)), 'unknown broker setting');
  for (const key of ['launcher', 'engine']) {
    const file = settings[key];
    need(typeof file === 'string' && path.isAbsolute(file) && fs.realpathSync(file) === file &&
      !inside(checkout, file) && !inside(scratch, file) && (fs.statSync(file).mode & 0o022) === 0,
    'broker paths must be trusted, canonical and outside writable roots');
  }
  need(fs.statSync(settings.launcher).isFile() && fs.statSync(settings.engine).isDirectory(), 'broker path type differs');
  fs.accessSync(settings.launcher, fs.constants.X_OK);
  need(fs.statSync(path.join(settings.engine, 'broker')).isDirectory(), 'BROKER_ENGINE must contain the broker package');
  need(typeof brokerHome === 'string' && path.isAbsolute(brokerHome) && fs.realpathSync(brokerHome) === brokerHome &&
    fs.statSync(brokerHome).isDirectory() && !inside(checkout, brokerHome) && !inside(scratch, brokerHome),
  'outer Broker needs its trusted home outside writable roots');
  // Only the trusted Broker uses this home. The sandbox supplies the body home.
  const env = {...profiles, HOME: brokerHome, BROKER_ENGINE: settings.engine, BROKER_SANDBOX_PREFIX: prefix.map(quote).join(' ')};
  return '#!/bin/bash\nset -eu\n' + Object.entries(env).map(([key, value]) =>
    'export ' + key + '=' + quote(value) + '\n').join('') + 'exec ' + quote(settings.launcher) + ' "$@"\n';
}
