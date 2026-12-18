import { retireSteps } from './history.js';
import { blockById, foldResult, foldWitness, hasReminder, pairById, plainText, resultText, rowById } from './transcript.js';

export const maxOperations = 24;
export const maxEdits = 96;
export const maxNoteChars = 2000;
export const maxRangeNoteChars = 8000;
export const maxCheckpointChars = 12000;

export function validNote(text, limit) {
  return typeof text === 'string' && !!text.trim() && text.length <= limit && !hasReminder(text);
}

export function checkedNote(text, limit = maxNoteChars) {
  if (typeof text === 'string' && text.length > limit) {
    throw new Error(`Note has ${text.length} characters. Shorten it to ${limit} or fewer.`);
  }
  if (!validNote(text, limit)) {
    throw new Error(`Use a non-empty note of at most ${limit} characters without a system reminder.`);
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

function callId(view, id) {
  if (typeof id === 'string' && id.startsWith('call:')) return id;
  const { row, block } = blockById(view, id);
  if (row.role === 'assistant' && block.type === 'tool_use') return `call:${block.id}`;
  if (row.role === 'user' && block.type === 'tool_result') return `call:${block.tool_use_id}`;
  throw new Error('Fold a tool result using candidates[].fold from context_outline.');
}

export function foldTarget(view, source) {
  const id = callId(view, source);
  const { call, result } = pairById(view, id);
  if (result.row.index >= view.boundary) throw new Error('This tool result is still current.');
  const { prefix, attachedReminder } = foldResult(result.block);
  const witness = foldWitness(call, result, attachedReminder ? prefix.trimEnd() : prefix);
  const edit = { kind: 'fold', id, witness, ...(attachedReminder && { keepTrailingWhitespace: true }) };
  return { edit, chars: prefix.length };
}

// Each member is independently restorable. If the first is restored, the next
// one carries the shared note, so no surviving fold points at a missing summary.
export function foldLabel(edit, edits) {
  const label = `[folded ${edit.id}] `;
  if (!edit.group) return label + checkedNote(edit.note);
  const first = edits.find(item => item.group === edit.group);
  return label + (first === edit ? `Range summary: ${checkedNote(edit.note, maxRangeNoteChars)}` : `Range summary on ${first.id}.`);
}

function restore(edits, id) {
  if (id === 'all') return [];
  const old = edits.find(item => item.id === id);
  if (!old) throw new Error(`No edit to restore: ${id}`);
  const rest = edits.filter(item => item !== old);
  if (!old.group || !old.note) return rest;
  const next = rest.find(item => item.group === old.group);
  if (!next) return rest;
  return rest.map(item => item.group !== old.group ? item : {
    ...item, group: next.id, ...(item === next && { note: old.note }),
  });
}

function textTarget(view, id) {
  const target = blockById(view, id);
  const { row, block } = target;
  if (row.role !== 'assistant' || row.index >= view.lastPrompt || !plainText(block) || hasReminder(block.text)) {
    throw new Error('Replace only plain assistant text from a completed user turn.');
  }
  return target;
}

export function fromOperation(view, op) {
  if ('fold' in op) {
    return { ...foldTarget(view, op.fold).edit, note: checkedNote(op.note) };
  }
  if ('foldRange' in op) {
    const { from, to, note: summary } = op.foldRange;
    checkedNote(summary, maxRangeNoteChars);
    const rows = closedRange(view, from, to).map(row => row.id);
    return { kind: 'range', id: from, rows, note: summary };
  }
  if ('id' in op && 'replacement' in op) {
    textTarget(view, op.id);
    return { kind: 'replace', id: op.id, text: op.replacement === null ? null : checkedNote(op.replacement) };
  }
  throw new Error('Unknown edit. Use fold, foldRange, id/replacement, or restore.');
}

export function compilePlan(view, active, operations, select = op => [fromOperation(view, op)]) {
  if (!Array.isArray(operations) || !operations.length || operations.length > maxOperations) {
    throw new Error(`Use between 1 and ${maxOperations} operations.`);
  }
  let edits = active.slice();
  for (const op of operations) {
    if (!op || typeof op !== 'object') throw new Error('Expected an edit operation.');
    if ('restore' in op) edits = restore(edits, op.restore);
    else edits.push(...select(op, edits));
  }
  if (edits.length > maxEdits) throw new Error(`Restore an edit before adding another (${maxEdits} active edits).`);
  return edits;
}

// Resolve every target before emitting a message. A stale or overlapping target
// rejects the entire projection; the caller can send the original request.
export function project(view, edits, surface = 'local') {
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
    if (edit.kind === 'checkpoint') {
      retireSteps(view, edit[surface], (row, i, value) => replacements.set(claim(row, i), value));
    } else if (edit.kind === 'fold') {
      const { call, result } = pairById(view, edit.id);
      const folded = foldResult(result.block, foldLabel(edit, edits), edit.keepTrailingWhitespace);
      const prefix = edit.keepTrailingWhitespace ? folded.prefix.trimEnd() : folded.prefix;
      if (result.row.index >= view.boundary || foldWitness(call, result, prefix) !== edit.witness) {
        throw new Error('Tool result is current or has changed.');
      }
      claim(call.row, call.position);
      const key = claim(result.row, result.position);
      replacements.set(key, { ...result.block, content: folded.content });
    } else if (edit.kind === 'replace') {
      const { row, position, block } = textTarget(view, edit.id);
      replacements.set(claim(row, position), edit.text === null ? null : { ...block, text: checkedNote(edit.text) });
    } else if (edit.kind === 'range') {
      const rows = closedRange(view, edit.id, edit.rows.at(-1));
      if (rows.length !== edit.rows.length || rows.some((row, i) => row.id !== edit.rows[i])) {
        throw new Error('The contents of the range changed.');
      }
      for (const row of rows) {
        row.blocks.forEach((block, i) => replacements.set(claim(row, i), null));
      }
      const summary = checkedNote(edit.note, maxRangeNoteChars);
      replacements.set(`${rows[0].index}/0`, { type: 'text', text: `[folded range ${edit.id}] ${summary}` });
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
