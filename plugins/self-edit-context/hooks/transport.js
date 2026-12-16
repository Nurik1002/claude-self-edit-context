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

export function withBody(event, { body, beta }) {
  const init = { ...event.init, body };
  // Let the HTTP client compute the length of the new body after compression.
  if (init.headers) init.headers = Object.fromEntries(Object.entries(init.headers).filter(([name]) => name.toLowerCase() !== 'content-length'));
  if (beta) {
    init.headers ??= {};
    const key = Object.keys(init.headers).find(name => name.toLowerCase() === 'anthropic-beta') ?? 'anthropic-beta';
    const existing = init.headers[key] ?? '';
    if (!existing.split(',').some(value => value.trim() === beta)) init.headers[key] = existing ? `${existing},${beta}` : beta;
  }
  return { ...event, init };
}

export function hasReceipt(view, receipt, planId) {
  const call = view.calls.get(receipt);
  const result = view.results.get(receipt);
  return !!call && !!result && result.row.index === call.row.index + 1
    && call.block.name === toolNames[2] && call.block.input?.apply === planId && !result.block.is_error;
}

// The summary is already a real assistant message: the checkpoint tool input.
// Keep it once, at its original authority, instead of inventing a user turn.
export function checkpointAnchor(view, edits) {
  const edit = edits.find(item => item.kind === 'checkpoint');
  if (!edit) return;
  const id = edit.id.slice('checkpoint:'.length);
  const call = view.calls.get(id);
  const result = view.results.get(id);
  const input = call?.block.input;
  if (!call || call.block.name !== toolNames[2] || input?.dryRun !== true || input.operations?.length !== 1
    || input.operations[0]?.checkpoint !== edit.note || !result || result.row.index !== call.row.index + 1 || result.block.is_error) {
    throw new Error('The original checkpoint summary is missing or changed.');
  }
  return view.messages[call.row.index];
}

// A checkpoint changes the prefix of later signed thinking. Undo changes it
// again. Let the provider discard only invalidated blocks, never edit a
// signature or override an explicit client policy.
function encodeRequest(body, messages, checkpointed) {
  const thinking = body.thinking;
  if (checkpointed && thinking?.type === 'adaptive' && thinking.block_binding === undefined
    && messages.some(m => m.role === 'assistant' && Array.isArray(m.content)
      && m.content.some(b => b.type === 'redacted_thinking' || b.type === 'thinking' && b.signature))) {
    const block_binding = { prefix_mismatch_behavior: 'drop_block' };
    return { beta: 'thinking-binding-controls-2026-08-01',
      body: JSON.stringify({ ...body, messages, thinking: { ...thinking, block_binding } }) };
  }
  return messages === body.messages ? {} : { body: JSON.stringify({ ...body, messages }) };
}

export function projectRequest(body, view, ledger) {
  if (!ledger.lastPlan && !ledger.edits.length) return { status: 'original' };
  if (!hasReceipt(view, ledger.receipt, ledger.lastPlan)) return { status: 'no matching apply call in this request' };
  if (!ledger.edits.length) return { status: 'original', ...encodeRequest(body, body.messages, ledger.checkpointed) };
  const anchor = checkpointAnchor(view, ledger.edits);
  const messages = project(view, ledger.edits, 'wire');
  if (anchor && !messages.includes(anchor)) throw new Error('The edit would remove the active summary.');
  return {
    status: 'projected',
    ...encodeRequest(body, messages, ledger.checkpointed),
    savedChars: JSON.stringify(body.messages).length - JSON.stringify(messages).length,
  };
}
