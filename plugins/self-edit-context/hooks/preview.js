import { checkedNote, compilePlan, foldLabel, foldTarget, fromOperation, maxCheckpointChars, maxEdits, maxNoteChars,
  maxOperations, maxRangeNoteChars, validNote } from './edits.js';
import { chooseHistory, historySteps } from './history.js';
import { checkOutgoing, matchesOutgoing, pairSources } from './outgoing.js';
import { toolNames } from './schema.js';

const shortlist = 5;

// Compare the local pair with the last outgoing pair before advertising it.
// Return only IDs, positions and sizes, never the actual command or result.
function verified(view, targets) {
  const choices = [];
  if (!targets) return choices;
  for (const [id, result] of view.results) {
    const call = view.calls.get(id);
    const foldId = `call:${id}`;
    if (!call || !result || !targets.folds.has(foldId) || toolNames.includes(call.block.name)) continue;
    try {
      const { edit, chars } = foldTarget(view, foldId);
      if (chars <= `[folded ${foldId}] `.length || !matchesOutgoing(targets, edit)) continue;
      choices.push({ edit, chars, tool: call.block.name, start: call.row, end: result.row });
    } catch {
      // A protected, incomplete or ambiguous local pair is never a candidate.
    }
  }
  return choices.sort((a, b) => b.chars - a.chars || a.end.index - b.end.index);
}

function remaining(choices, edits) {
  const taken = new Set(edits.map(edit => edit.id));
  const rows = new Set(edits.flatMap(edit => edit.kind === 'range' ? edit.rows : []));
  const archived = new Set(edits.find(edit => edit.kind === 'checkpoint')?.local.ordinals);
  return choices.filter(c => !archived.has(c.start.ordinal) && !taken.has(c.edit.id) && !rows.has(c.start.id) && !rows.has(c.end.id));
}

export function candidates(view, edits, targets) {
  const available = Math.min(shortlist, maxEdits - edits.length);
  if (available <= 0) return [];
  return remaining(verified(view, targets), edits).slice(0, available)
    .map(c => ({ fold: c.edit.id, tool: c.tool, row: c.end.index, chars: c.chars, maxNoteChars }));
}

// A worker may never get a second human prompt. A whole-row collapse would
// remove live context. Offer only complete results inside the exact bounds.
function withinRange(view, range, choices, budget) {
  const start = view.byRow.get(range.from);
  const end = view.byRow.get(range.to);
  if (start?.role !== 'assistant' || !end || end.index <= start.index) return [];
  const selected = [];
  for (const choice of choices) {
    if (selected.length >= Math.min(shortlist, budget)) break;
    if (choice.start.index < start.index || choice.end.index > end.index) continue;
    // Any member may need to carry the whole note after a partial restore.
    const edit = { ...choice.edit, group: choice.edit.id, note: range.note };
    if (choice.chars > foldLabel(edit, [edit]).length) selected.push(choice);
  }
  selected.sort((a, b) => a.start.index - b.start.index);
  return selected.map(({ edit }, i) => ({
    ...edit, group: selected[0].edit.id, ...(i === 0 && { note: range.note }),
  }));
}

function checkpointPlan(view, active, operations, options) {
  const { targets, callId, target } = options;
  if (!targets) throw new Error('No supported main Messages API request is available to verify these edits.');
  if (operations.length !== 1) throw new Error('Use a checkpoint alone with one cumulative summary.');
  const note = checkedNote(operations[0]?.checkpoint, maxCheckpointChars);
  const local = historySteps(view, pairSources(view, { directory: options.directory }));
  const history = chooseHistory(local, targets.history, { note, target });
  if (!history) return { savedChars: 0, status: 'Within the history budget or no verified older steps. Continue without another checkpoint.' };
  const id = `checkpoint:${callId}`;
  const edit = { kind: 'checkpoint', id, note, local: history.local, wire: history.wire };
  return { edits: [edit], skipped: [], resultOnly: [], checkpoint: { id, ...history.stats, supersedes: active.length } };
}

export function previewPlan(view, active, operations, targets, options = {}) {
  if (Array.isArray(operations) && operations.some(op => op?.checkpoint !== undefined)) {
    return checkpointPlan(view, active, operations, { ...options, targets });
  }
  const skipped = [];
  const resultOnly = [];
  let choices;
  let extra = 0;
  const edits = compilePlan(view, active, operations, (op, existing) => {
    if (!targets) throw new Error('No supported main Messages API request is available to verify these edits.');
    let edit;
    try {
      edit = fromOperation(view, op);
      if (existing.length >= maxEdits) throw new Error('No space left. Restore a previous edit first.');
      checkOutgoing(targets, [edit]);
      if (existing.some(item => item.id === edit.id)) throw new Error('Already selected. Restore the edit first.');
      return [edit];
    } catch (error) {
      const range = op.foldRange;
      if (range && validNote(range.note, maxRangeNoteChars)) {
        choices ??= verified(view, targets);
        const budget = Math.min(maxOperations - operations.length - extra + 1, maxEdits - existing.length);
        const subset = withinRange(view, range, remaining(choices, existing), budget);
        if (subset.length) {
          extra += subset.length - 1;
          resultOnly.push({ from: range.from, to: range.to, reason: error.message, folds: subset.map(item => item.id) });
          return subset;
        }
      }
      skipped.push({ id: edit?.id ?? op.fold ?? range?.from ?? op.id, reason: error.message });
      return [];
    }
  });
  if (skipped.length === operations.length) {
    const suggestions = candidates(view, active, targets);
    const status = suggestions.length
      ? 'No edits selected. Check skipped[].reason and candidates[].maxNoteChars before trying again.'
      : 'No edits selected and no verified folds to suggest. Continue without editing.';
    return { skipped, candidates: suggestions, savedChars: 0, status };
  }
  checkOutgoing(targets, edits);
  return { edits, skipped, resultOnly };
}
