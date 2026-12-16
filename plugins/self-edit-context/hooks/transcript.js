// Normalize only host metadata that the sender can omit. Tool inputs stay exact.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function forFingerprint(block) {
  const { cache_control, ...content } = block;
  if (content.type === 'tool_use' && content.caller?.type === 'direct' && Object.keys(content.caller).length === 1) {
    delete content.caller;
  }
  return content;
}

// A change detector, not an authorization token. Duplicate row IDs are ambiguous.
export function fingerprint(value) {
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

// Claude can attach a reminder after a read in the session view, then promote
// it to a separate system row on the wire. Only the actual result is a target.
export function foldResult(block, label = '', keepTrailingWhitespace = false) {
  const string = typeof block.content === 'string';
  const parts = string ? [{ type: 'text', text: block.content }] : block.content;
  if (!Array.isArray(parts) || !parts.length || !parts.every(plainText)) throw new Error('This tool result has protected content.');
  const prefix = [];
  const folded = [];
  let inReminder = false;
  for (const part of parts) {
    if (inReminder) { folded.push(part); continue; }
    const marker = part.text.indexOf('<system-reminder');
    let end = part.text.length;
    if (marker !== -1) {
      if (!part.text.startsWith('<system-reminder>', marker) || (marker > 0 && part.text[marker - 1] !== '\n')) {
        throw new Error('This tool result has protected content.');
      }
      inReminder = true;
      end = marker;
    }
    if (inReminder || (keepTrailingWhitespace && part === parts.at(-1))) {
      // The host trims the result before attaching a reminder. Keep its real
      // separator in each representation; only compare the folded prefix.
      end = part.text.slice(0, end).trimEnd().length;
      if (inReminder && !end) { folded.push(part); continue; }
    }
    const first = !prefix.length;
    prefix.push(part.text.slice(0, end));
    const tail = part.text.slice(end);
    if (first || tail || part.cache_control) {
      folded.push({ ...part, text: (first ? label : tail ? '' : '…') + tail });
    }
  }
  if (!prefix.length || (inReminder && !prefix.some(text => text.trim()))) throw new Error('This tool result has protected content.');
  return { prefix: prefix.join('\n'), content: string ? folded[0].text : folded, attachedReminder: inReminder };
}

function addUnique(map, key, item) {
  map.set(key, map.has(key) ? null : item);
}

export function indexMessages(messages) {
  if (!Array.isArray(messages) || messages.length > 4096) throw new Error('Unsupported transcript size.');
  const byRow = new Map();
  const calls = new Map();
  const results = new Map();
  const assistants = [];
  let lastPrompt = -1;
  let lastAssistant = -1;
  const rows = messages.map((message, index) => {
    const { role, content } = message;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (!['user', 'assistant', 'system'].includes(role) || !Array.isArray(blocks)
      || blocks.some(block => !block || typeof block.type !== 'string')) {
      throw new Error('Unsupported message format.');
    }
    const id = `row:${fingerprint([role, blocks.map(forFingerprint)])}`;
    const row = { id, index, role, blocks };
    addUnique(byRow, id, row);
    blocks.forEach((block, position) => {
      const slot = { row, position, block };
      if (role === 'assistant' && block.type === 'tool_use') addUnique(calls, block.id, slot);
      if (role === 'user' && block.type === 'tool_result') addUnique(results, block.tool_use_id, slot);
    });
    if (role === 'assistant') {
      lastAssistant = index;
      row.ordinal = assistants.length;
      assistants.push(row);
    } else if (role === 'user' && !blocks.some(block => block.type === 'tool_result')
      && blocks.some(block => plainText(block) && !hasReminder(block.text))) lastPrompt = index;
    return row;
  });
  return { messages, rows, assistants, byRow, calls, results, lastPrompt, boundary: Math.max(lastPrompt, lastAssistant) };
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

export function foldWitness(call, result, prefix = foldResult(result.block).prefix) {
  return fingerprint([forFingerprint(call.block), !!result.block.is_error, prefix]);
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
