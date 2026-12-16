import { blockById, foldResult, foldWitness, hasReminder, pairById, plainText, resultText, rowById } from './transcript.js';

function note(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 2000 || hasReminder(text)) {
    throw new Error('Use a non-empty note of at most 2000 characters without a system reminder.');
  }
  return text;
}

function closedRange(view, from, to) {
  const start = rowById(view, from);
  const end = rowById(view, to);
  if (start.role !== 'assistant' || end.index < start.index || end.index >= view.lastPrompt) {
    throw new Error('A range must start with an assistant row and end before a later user prompt.');
  }
  if (end.index - start.index >= 128) throw new Error('Use at most 128 rows per range.');
  const rows = view.rows.slice(start.index, end.index + 1);
  for (const row of rows) {
    rowById(view, row.id);
    for (const block of row.blocks) {
      if (row.role === 'assistant' && plainText(block) && !hasReminder(block.text)) continue;
      const call = row.role === 'assistant' && block.type === 'tool_use';
      const result = row.role === 'user' && block.type === 'tool_result';
      if (!call && !result) throw new Error('Ranges cannot include prompts, reminders, thinking, media or unknown blocks.');
      const pair = pairById(view, `call:${call ? block.id : block.tool_use_id}`);
      const text = resultText(pair.result.block);
      if (text === null || hasReminder(text)) throw new Error('Range contains a protected tool result.');
      if (pair.call.row.index < start.index || pair.result.row.index > end.index) {
        throw new Error('Range would split a tool call from its result.');
      }
    }
  }
  return rows;
}

function fromOperation(view, op) {
  if ('fold' in op) {
    const { call, result } = pairById(view, op.fold);
    const { prefix, attachedReminder } = foldResult(result.block);
    const witness = foldWitness(call, result, attachedReminder ? prefix.trimEnd() : prefix);
    return { kind: 'fold', id: op.fold, witness, note: note(op.note), ...(attachedReminder && { keepTrailingWhitespace: true }) };
  }
  if ('foldRange' in op) {
    const { from, to, note: summary } = op.foldRange;
    const rows = closedRange(view, from, to).map(row => row.id);
    return { kind: 'range', id: from, rows, note: note(summary) };
  }
  if ('id' in op && 'replacement' in op) {
    return { kind: 'replace', id: op.id, text: op.replacement === null ? null : note(op.replacement) };
  }
  throw new Error('Unknown edit. Use fold, foldRange, id/replacement, or restore.');
}

export function compilePlan(view, active, operations) {
  if (!Array.isArray(operations) || !operations.length || operations.length > 24) {
    throw new Error('Use between 1 and 24 operations.');
  }
  let edits = active.slice();
  for (const op of operations) {
    if (!op || typeof op !== 'object') throw new Error('Expected an edit operation.');
    if ('restore' in op) {
      if (op.restore === 'all') edits = [];
      else {
        if (!edits.some(edit => edit.id === op.restore)) throw new Error(`No edit to restore: ${op.restore}`);
        edits = edits.filter(edit => edit.id !== op.restore);
      }
    } else edits.push(fromOperation(view, op));
  }
  if (edits.length > 96) throw new Error('Restore an edit before adding another (96 active edits).');
  return edits;
}

// Resolve every target before emitting a message. A stale or overlapping target
// rejects the entire projection; the caller can send the original request.
export function project(view, edits) {
  if (!edits.length) return view.messages;
  const replacements = new Map();
  const occupied = new Set();
  function claim(row, position) {
    const key = `${row.index}/${position}`;
    if (occupied.has(key)) throw new Error('Overlapping edits: restore the old edit first.');
    occupied.add(key);
    return key;
  }
  for (const edit of edits) {
    if (edit.kind === 'fold') {
      const { call, result } = pairById(view, edit.id);
      const folded = foldResult(result.block, `[folded ${edit.id}] ${note(edit.note)}`, edit.keepTrailingWhitespace);
      const prefix = edit.keepTrailingWhitespace ? folded.prefix.trimEnd() : folded.prefix;
      if (result.row.index >= view.boundary || foldWitness(call, result, prefix) !== edit.witness) {
        throw new Error('Tool result is current or has changed.');
      }
      claim(call.row, call.position);
      const key = claim(result.row, result.position);
      replacements.set(key, { ...result.block, content: folded.content });
    } else if (edit.kind === 'replace') {
      const { row, position, block } = blockById(view, edit.id);
      if (row.role !== 'assistant' || row.index >= view.lastPrompt || !plainText(block) || hasReminder(block.text)) {
        throw new Error('Replace only plain assistant text from a completed user turn.');
      }
      replacements.set(claim(row, position), edit.text === null ? null : { ...block, text: note(edit.text) });
    } else if (edit.kind === 'range') {
      const rows = closedRange(view, edit.id, edit.rows.at(-1));
      if (rows.length !== edit.rows.length || rows.some((row, i) => row.id !== edit.rows[i])) {
        throw new Error('The contents of the range changed.');
      }
      for (const row of rows) {
        row.blocks.forEach((block, i) => replacements.set(claim(row, i), null));
      }
      replacements.set(`${rows[0].index}/0`, { type: 'text', text: `[folded range ${edit.id}] ${note(edit.note)}` });
    } else throw new Error('Unknown saved edit.');
  }
  return view.rows.flatMap(row => {
    let changed = false;
    const content = row.blocks.flatMap((block, i) => {
      const key = `${row.index}/${i}`;
      if (!replacements.has(key)) return [block];
      changed = true;
      const replacement = replacements.get(key);
      return replacement === null ? [] : [replacement];
    });
    if (!changed) return [view.messages[row.index]];
    return content.length ? [{ ...view.messages[row.index], content }] : [];
  });
}
