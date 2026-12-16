// Only cache placement differs between some API transcript reads and sends.
// Keep fields inside tool inputs: a file called "cache_control" is still data.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function withoutCache(block) {
  const { cache_control, ...content } = block;
  return content;
}

// A change detector, not an authorization token. Duplicate row IDs are ambiguous.
function fingerprint(value) {
  const text = JSON.stringify(canonical(value));
  let left = 2166136261;
  let right = 5381;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    left = Math.imul(left ^ code, 16777619);
    right = Math.imul(right, 33) ^ code;
  }
  return `${text.length.toString(36)}-${(left >>> 0).toString(36)}-${(right >>> 0).toString(36)}`;
}

export function plainText(block) {
  return block.type === 'text' && typeof block.text === 'string'
    && Object.keys(block).every(key => ['type', 'text', 'cache_control'].includes(key));
}

export function resultText(block) {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content) && block.content.every(plainText)) {
    return block.content.map(part => part.text).join('\n');
  }
  return null;
}

export function hasReminder(text) {
  return text.includes('<system-reminder');
}

function addUnique(map, key, item) {
  map.set(key, map.has(key) ? null : item);
}

export function indexMessages(messages) {
  if (!Array.isArray(messages) || messages.length > 4096) throw new Error('Unsupported transcript size.');
  const byRow = new Map();
  const calls = new Map();
  const results = new Map();
  let lastPrompt = -1;
  let lastAssistant = -1;
  const rows = messages.map((message, index) => {
    const { role, content } = message;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (!['user', 'assistant'].includes(role) || !Array.isArray(blocks)
      || blocks.some(block => !block || typeof block.type !== 'string')) {
      throw new Error('Unsupported message format.');
    }
    const id = `row:${fingerprint([role, blocks.map(withoutCache)])}`;
    const row = { id, index, role, blocks };
    addUnique(byRow, id, row);
    blocks.forEach((block, position) => {
      const slot = { row, position, block };
      if (role === 'assistant' && block.type === 'tool_use') addUnique(calls, block.id, slot);
      if (role === 'user' && block.type === 'tool_result') addUnique(results, block.tool_use_id, slot);
    });
    if (role === 'assistant') lastAssistant = index;
    else if (!blocks.some(block => block.type === 'tool_result')
      && blocks.some(block => plainText(block) && !hasReminder(block.text))) lastPrompt = index;
    return row;
  });
  return { messages, rows, byRow, calls, results, lastPrompt, boundary: Math.max(lastPrompt, lastAssistant) };
}

export function rowById(view, id) {
  const row = view.byRow.get(id);
  if (!row) throw new Error(`Missing or ambiguous row: ${id}`);
  return row;
}

export function blockById(view, id) {
  const parts = /^(row:[a-z0-9-]+)\/b(0|[1-9]\d*)$/.exec(id);
  if (!parts) throw new Error('Expected a block ID from context_outline.');
  const row = rowById(view, parts[1]);
  const position = Number(parts[2]);
  if (!row.blocks[position]) throw new Error('Block no longer exists.');
  return { row, position, block: row.blocks[position] };
}

export function pairById(view, id) {
  const key = id.startsWith('call:') ? id.slice(5) : '';
  const call = view.calls.get(key);
  const result = view.results.get(key);
  if (!call || !result || result.row.index !== call.row.index + 1) {
    throw new Error(`Missing, ambiguous, or unfinished tool pair: ${id}`);
  }
  return { call, result };
}

export function foldWitness(call, result) {
  const text = resultText(result.block);
  if (text === null || hasReminder(text)) throw new Error('This tool result has protected content.');
  return fingerprint([withoutCache(call.block), !!result.block.is_error, text]);
}

export function blockLabel(block) {
  if (block.type === 'tool_use') return `call:${block.id} ${block.name}`;
  if (block.type === 'tool_result') return `result of call:${block.tool_use_id}`;
  if (plainText(block)) return block.text.slice(0, 72);
  return `[${block.type}: protected]`;
}

export function readableBlock(block) {
  if (plainText(block)) return block.text;
  if (block.type === 'tool_result') return resultText(block) ?? '[non-text result: protected]';
  if (block.type === 'tool_use') return `${block.name} ${JSON.stringify(block.input)}`;
  return `[${block.type}: protected]`;
}
