import { project } from './edits.js';
import { allowsMain } from './main-step.js';
import { toolNames } from './schema.js';

// Bound the uncompressed request body the engine passes to the hook.
const maxBodyChars = 16 * 1024 * 1024;
const endpoint = /^https:\/\/(?:api\.anthropic\.com\/v1\/messages|[a-z0-9-]+\.services\.ai\.azure\.com\/anthropic\/v1\/messages)(?:\?[^#]*)?$/i;

export function mainRequest(event, origin, step) {
  if (origin !== 'engine' || event.init?.method !== 'POST' || !endpoint.test(event.url)) return null;
  if (!allowsMain(event.init.headers, step?.owner)) return null;
  if (Object.keys(event.init.headers ?? {}).some(key => ['content-md5', 'digest', 'content-digest', 'signature', 'signature-input'].includes(key.toLowerCase()))) return null;
  const raw = event.init.body;
  if (typeof raw !== 'string') return null;
  if (raw.length > maxBodyChars) return { unavailable: 'Request exceeds the self-edit size limit.' };
  try {
    const body = JSON.parse(raw);
    if (!Array.isArray(body?.messages)) return null;
    const live = step?.owner && !step.answered && step.model && body.model === step.model && body.stream === true;
    // A continuation can only append. Even a full-looking list of messages
    // and tools is insufficient proof of what the server already holds.
    if (body.thread?.type === 'continue' || body.thread?.previous_message_id) {
      return live ? { body, continuation: true } : null;
    }
    if (!Array.isArray(body.tools)) return null;
    const tools = new Set(body.tools.map(tool => tool.name));
    if (toolNames.every(name => tools.has(name))) return { body };
    // After an SDK retry the engine can revert to its startup tool list.
    // Only a live, matching main step can request the second identity check.
    if (!live || !tools.size) return null;
    return { body, retry: true };
  } catch {
    return null;
  }
}

export function withBody(event, { body, beta }) {
  const init = { ...event.init, body };
  const names = Object.keys(init.headers ?? {});
  const lengths = names.filter(name => name.toLowerCase() === 'content-length');
  const key = names.find(name => name.toLowerCase() === 'anthropic-beta') ?? 'anthropic-beta';
  const existing = beta ? init.headers?.[key] ?? '' : '';
  const addBeta = beta && !existing.split(',').some(value => value.trim() === beta);
  // Keep the host's header map unless the client must recompute length or
  // the existing adaptive-thinking request needs the binding control.
  if (lengths.length || addBeta) {
    init.headers = { ...init.headers };
    for (const name of lengths) delete init.headers[name];
    if (addBeta) init.headers[key] = existing ? `${existing},${beta}` : beta;
  }
  return { ...event, init };
}

export function hasReceipt(view, receipt, planId) {
  const call = view.calls.get(receipt);
  const result = view.results.get(receipt);
  return !!call && !!result && result.row.index === call.row.index + 1
    && call.block.name === toolNames[2] && call.block.input?.apply === planId && !result.block.is_error;
}

// A replay without the tool schema can serialize the preview arguments as
// strings. Decode just this field once, without changing the sent tool call.
function matchesPreview(input, note) {
  if (input?.apply !== undefined || ![true, 'true'].includes(input?.dryRun)) return false;
  let operations = input.operations;
  if (typeof operations === 'string') {
    try { operations = JSON.parse(operations); } catch { return false; }
  }
  return Array.isArray(operations) && operations.length === 1 && operations[0]?.checkpoint === note
    && Object.keys(operations[0]).length === 1;
}

// The summary is already a real assistant message: the checkpoint tool input.
// Keep it once, at its original authority, instead of inventing a user turn.
export function checkpointAnchor(view, edits) {
  const edit = edits.find(item => item.kind === 'checkpoint');
  if (!edit) return;
  const id = edit.id.slice('checkpoint:'.length);
  const call = view.calls.get(id);
  const result = view.results.get(id);
  if (!call || call.block.name !== toolNames[2] || !matchesPreview(call.block.input, edit.note)
    || !result || result.row.index !== call.row.index + 1 || result.block.is_error) {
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
