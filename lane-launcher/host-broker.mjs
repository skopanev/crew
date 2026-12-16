import fs from 'node:fs';
import path from 'node:path';

const need = (ok, text) => { if (!ok) throw new Error('HOST_BROKER: ' + text); };
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
export function brokerWrapper(settings, {binary, prefix, profiles, checkout, scratch}) {
  if (!settings) return null;
  need(settings && typeof settings === 'object' && !Array.isArray(settings) &&
    Object.keys(settings).every(key => ['launcher', 'engine', 'account', 'accountEnv'].includes(key)), 'unknown broker setting');
  for (const key of ['launcher', 'engine']) {
    const file = settings[key];
    need(typeof file === 'string' && path.isAbsolute(file) && fs.realpathSync(file) === file &&
      !inside(checkout, file) && !inside(scratch, file) && (fs.statSync(file).mode & 0o022) === 0,
    'broker paths must be trusted, canonical and outside writable roots');
  }
  need(fs.statSync(settings.launcher).isFile() && fs.statSync(settings.engine).isDirectory(), 'broker path type differs');
  fs.accessSync(settings.launcher, fs.constants.X_OK);
  need(fs.statSync(path.join(settings.engine, 'broker')).isDirectory(), 'BROKER_ENGINE must contain the broker package');
  need(typeof settings.account === 'string' && settings.account.trim() && !/[\0\r\n]/.test(settings.account) &&
    typeof settings.accountEnv === 'string' && /^[A-Z][A-Z_]*_ACCOUNT$/.test(settings.accountEnv), 'a dedicated account is required');
  const env = {...profiles, BROKER_ENGINE: settings.engine, BROKER_SANDBOX_PREFIX: prefix.map(quote).join(' '),
    [settings.accountEnv]: settings.account};
  return '#!/bin/bash\nset -eu\n' + Object.entries(env).map(([key, value]) =>
    'export ' + key + '=' + quote(value) + '\n').join('') + 'exec ' + quote(settings.launcher) + ' "$@"\n';
}
