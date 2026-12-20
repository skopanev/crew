// Keep server diagnostics while removing credentials from both error forms.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function safeJoppaError(value, token = '') {
  if (typeof value === 'string') {
    if (token) value = value.replaceAll(token, '[credential]');
    return value.replace(/\bBearer\s+\S+|\bjpr_[a-zA-Z0-9_-]+/gi, '[credential]');
  }
  if (Array.isArray(value)) return value.map(item => safeJoppaError(item, token));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /token|authorization|cookie|password|secret|credential/i.test(key) ? '[credential]' : safeJoppaError(item, token)]));
}

// Only the local adapter can refuse one candidate. A server or transport error stops the pass.
export const candidateRefused = error => error?.code === 'CANDIDATE_REFUSED' &&
  error.name !== 'JoppaTransportError' && !error.tool && !error.rpcError;

export const claimRefused = error => error?.claimValidation || candidateRefused(error) ||
  ['DEPENDENCY_INVALID', 'CANDIDATE_INVALID'].includes(error?.code);

export function joppaRpcError(detail, token = '') {
  const rpc = safeJoppaError(detail, token);
  const error = new Error('Joppa rejected the MCP operation: ' + JSON.stringify(rpc ?? 'Missing result').slice(0, 2000));
  error.rpcError = rpc;
  if (rpc?.code === -32602) error.rejected = true;
  return error;
}

export function joppaToolError(result, tool, token = '') {
  const texts = (result.content || []).filter(item => item.type === 'text').map(item => item.text);
  let detail = result.structuredContent;
  if (!object(detail)) {
    try { detail = texts.length === 1 ? JSON.parse(texts[0]) : null; } catch {}
  }
  detail = safeJoppaError(detail && Object.keys(detail).length ? detail : texts.join(' ') || 'TOOL_ERROR', token);
  const message = detail?.error ?? detail;
  const extra = object(detail) && Object.keys(detail).some(key => key !== 'error') ? ' ' + JSON.stringify(detail) : '';
  const error = new Error(`Joppa ${tool}: ${typeof message === 'string' ? message : JSON.stringify(message)}${extra}`.replaceAll('\n', ' ').slice(0, 2000));
  Object.assign(error, {rejected: true, tool, toolError: detail});
  return error;
}

// Only this explicit server refusal proves that an object write did not happen.
export function staleOutcomeAddress(error) {
  if (error.tool !== 'joppa_batch' || !error.rejected) return null;
  const detail = error.toolError?.error ?? error.toolError;
  const text = error.rpcError?.message ?? (typeof detail === 'string' ? detail : detail?.message);
  return /(?:^|\b)stale object revision on (\S+): sent \d+, current is \d+(?:$|\b)/.exec(text || '')?.[1] ?? null;
}
