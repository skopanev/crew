import fs from 'node:fs';
import path from 'node:path';

const need = (ok, text) => { if (!ok) throw new Error('HOST_BROKER: ' + text); };
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
export function checkBroker(settings, {checkout, scratch, brokerHome, name}) {
  const label = 'host.brokers.' + name;
  need(settings && typeof settings === 'object' && !Array.isArray(settings) &&
    Object.keys(settings).every(key => ['launcher', 'engine'].includes(key)), 'unknown broker setting');
  for (const key of ['launcher', 'engine']) {
    const file = settings[key], field = label + '.' + key;
    need(typeof file === 'string' && path.isAbsolute(file) && !/[\0\r\n]/.test(file), field + ' needs an absolute path');
    let stat;
    try {
      need(fs.realpathSync(file) === file, field + ' is not canonical: ' + file);
      stat = fs.statSync(file);
      if (key === 'launcher') fs.accessSync(file, fs.constants.X_OK);
      else need(fs.statSync(path.join(file, 'broker')).isDirectory(), field + ' must contain the broker package');
    } catch (error) {
      if (!error.code) throw error;
      throw new Error('HOST_BROKER: ' + field + ' ' + error.code + ': ' + file);
    }
    need(key === 'launcher' ? stat.isFile() : stat.isDirectory(), field + ' has the wrong type: ' + file);
    need(!(stat.mode & 0o022), field + ' permits group or public writes: ' + file);
    need(!inside(checkout, file) && !inside(scratch, file), field + ' enters a writable root: ' + file);
  }
  need(typeof brokerHome === 'string' && path.isAbsolute(brokerHome) && fs.realpathSync(brokerHome) === brokerHome &&
    fs.statSync(brokerHome).isDirectory() && !inside(checkout, brokerHome) && !inside(scratch, brokerHome),
  'outer Broker needs its trusted home outside writable roots');
}
export function brokerWrapper(settings, options) {
  if (settings === undefined) return null;
  checkBroker(settings, options);
  const {prefix, profiles, brokerHome, name, binary} = options;
  // Only the trusted Broker uses this home. The sandbox supplies the body home.
  const env = {...profiles, HOME: brokerHome, BROKER_ENGINE: settings.engine, BROKER_SANDBOX_PREFIX: prefix.map(quote).join(' ')};
  if (name === 'claude') env.BROKER_BIN_CLAUDE = binary;
  if (name === 'codex') env.BROKER_BIN_CODEX = binary;
  return '#!/bin/bash\nset -eu\nunset BROKER_BIN_CLAUDE BROKER_BIN_CODEX\n' + Object.entries(env).map(([key, value]) =>
    'export ' + key + '=' + quote(value) + '\n').join('') + 'exec ' + quote(settings.launcher) + ' "$@"\n';
}
