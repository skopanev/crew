// Read one bounded JSON-RPC response from HTTP or SSE.
const maxBytes = 8 * 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export async function responseMessage(response, id) {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder('utf-8', {fatal: true});
  const stream = response.headers.get('Content-Type')?.includes('text/event-stream');
  let buffer = '', size = 0;
  try {
    while (reader) {
      const {value, done} = await reader.read();
      if (done) { buffer += decoder.decode(); break; }
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Joppa response exceeds 8 MiB');
      buffer += decoder.decode(value, {stream: true});
      if (!stream) continue;
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const event = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart());
        if (!data.length) continue;
        const item = JSON.parse(data.join('\n'));
        if (object(item) && item.id === id) return item;
      }
    }
    return stream ? undefined : JSON.parse(buffer);
  } finally {
    await reader?.cancel().catch(() => {});
  }
}
