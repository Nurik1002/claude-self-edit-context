import { project } from './edits.js';
import { toolNames } from './schema.js';

// The 4 MiB limit on a mod's own $.http.fetch call is not an indexing
// budget for the uncompressed body of an engine event. Bound our own parser.
const maxBodyChars = 16 * 1024 * 1024;
const endpoint = /^https:\/\/(?:api\.anthropic\.com\/v1\/messages|[a-z0-9-]+\.services\.ai\.azure\.com\/anthropic\/v1\/messages)(?:\?[^#]*)?$/i;

export function mainRequest(event, origin) {
  if (origin !== 'engine' || event.init?.method !== 'POST' || !endpoint.test(event.url)) return null;
  if (Object.keys(event.init.headers ?? {}).some(key => ['content-md5', 'digest', 'content-digest', 'signature', 'signature-input'].includes(key.toLowerCase()))) return null;
  const raw = event.init.body;
  if (typeof raw !== 'string') return null;
  if (raw.length > maxBodyChars) return { unavailable: 'Request exceeds the self-edit size limit.' };
  try {
    const body = JSON.parse(raw);
    if (!Array.isArray(body?.messages) || !Array.isArray(body.tools)) return null;
    const tools = new Set(body.tools.map(tool => tool.name));
    return toolNames.every(name => tools.has(name)) ? { body } : null;
  } catch {
    return null;
  }
}

export function withBody(event, body) {
  const init = { ...event.init, body };
  // Let the HTTP client compute the length of the new body after compression.
  if (init.headers) init.headers = Object.fromEntries(Object.entries(init.headers).filter(([name]) => name.toLowerCase() !== 'content-length'));
  return { ...event, init };
}

export function hasReceipt(view, receipt, planId) {
  const call = view.calls.get(receipt);
  const result = view.results.get(receipt);
  return !!call && !!result && result.row.index === call.row.index + 1
    && call.block.name === toolNames[2] && call.block.input?.apply === planId && !result.block.is_error;
}

export function projectRequest(body, view, ledger) {
  if (!ledger.lastPlan && !ledger.edits.length) return { status: 'original' };
  if (!hasReceipt(view, ledger.receipt, ledger.lastPlan)) return { status: 'no matching apply call in this request' };
  if (!ledger.edits.length) return { status: 'original' };
  const messages = project(view, ledger.edits);
  return {
    status: 'projected',
    body: JSON.stringify({ ...body, messages }),
    savedChars: JSON.stringify(body.messages).length - JSON.stringify(messages).length,
  };
}
