// Foundry can omit the class hint and redact the session ID. Neither is
// positive evidence. Reject conflicting hints even with a full tool list.
const otherLoops = new Set(['x-claude-code-agent-id', 'x-claude-code-parent-agent-id',
  'x-claude-code-agent-type', 'x-claude-code-compaction']);

export function allowsMain(headers, owner) {
  for (const key of Object.keys(headers ?? {})) {
    const name = key.toLowerCase();
    if (otherLoops.has(name)) return false;
    if (name !== 'x-claude-code-request-class' && name !== 'x-claude-code-session-id') continue;
    const value = headers[key];
    if (value === '[redacted]') continue;
    if (name === 'x-claude-code-request-class' && value !== 'main') return false;
    if (name === 'x-claude-code-session-id' && value !== owner) return false;
  }
  return true;
}

function matchesTail(recent, rows) {
  const later = rows.slice(1);
  if (later.some(row => row.blocks.some(b => b.type === 'tool_use' || b.type === 'tool_result'))) return false;
  if (recent.some(r => r.toolUses?.length)) return false;
  if (recent.some(r => r.role === 'assistant') !== later.some(r => r.role === 'assistant')) return false;
  const prompt = recent.findLast(r => r.role === 'user');
  if (!prompt) return !later.some(r => r.role === 'user');
  // The host joins text in its local summary. On the wire the same prompt
  // can be wrapped in a single block or split across blocks after media.
  const last = rows.findLast(row => row.role === 'user');
  const texts = last.blocks.filter(b => b.type === 'text').map(b => b.text);
  return !!prompt.text && (texts.at(-1)?.includes(prompt.text) || texts.join('\n').endsWith(prompt.text));
}

// Identify the loop, not the edit targets. The latter still need independent
// exact source checks, including the original tool inputs, on every send.
export function matchesRecentExchange(view, recent) {
  const at = recent.findLastIndex(r => r.role === 'user' && r.toolResults?.length);
  if (at < 1) return false;
  const local = recent[at].toolResults.at(-1);
  const id = local.tool_use_id;
  const call = view.calls.get(id);
  const result = view.results.get(id);
  if (!id || !call || !result || result.row.index !== call.row.index + 1) return false;
  if (result.row.blocks.findLast(b => b.type === 'tool_result') !== result.block) return false;
  if (!!result.block.is_error !== !!local.isError) return false;
  const uses = recent.slice(0, at).flatMap(r => r.toolUses ?? []).filter(use => use.tool_use_id === id);
  if (uses.length !== 1 || uses[0].tool !== call.block.name) return false;
  if (recent.flatMap(r => r.toolResults ?? []).filter(r => r.tool_use_id === id).length !== 1) return false;
  return matchesTail(recent.slice(at + 1), view.rows.slice(result.row.index));
}
