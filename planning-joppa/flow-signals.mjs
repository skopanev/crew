import {require} from './common.mjs';

export function emit(name, value) {
  require(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), 'invalid workflow variable');
  const content = typeof value === 'string' ? value : JSON.stringify(value);
  require(Buffer.byteLength(content) < 100000, `${name}: context too large; narrow the AC`);
  require(!content.includes('</signal:var>'), 'reserved signal delimiter in context');
  console.log(`<signal:var key=${name}>${content}</signal:var>`);
}
