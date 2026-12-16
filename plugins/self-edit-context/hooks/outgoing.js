import { historyIndex, matchesHistory } from './history.js';
import { foldResult, foldWitness } from './transcript.js';

// Keep only positions and fingerprints between requests. The session view and
// the provider can render the same call differently, particularly after resume.
export function pairSources(view) {
  const folds = new Map();
  for (const [id, result] of view.results) {
    const call = view.calls.get(id);
    if (!call || !result || result.row.index !== call.row.index + 1 || result.row.index >= view.boundary) continue;
    try {
      const { prefix, attachedReminder } = foldResult(result.block);
      const exact = foldWitness(call, result, prefix);
      const trimmed = prefix.trimEnd();
      folds.set(`call:${id}`, { exact, trimmed: trimmed === prefix ? exact : foldWitness(call, result, trimmed), attached: attachedReminder });
    } catch {
      // A protected result is not a fold target.
    }
  }
  return folds;
}

export function outgoingTargets(view, model) {
  const folds = pairSources(view);
  const rows = new Map();
  const rangeRows = new Map();
  for (const row of view.rows.slice(0, Math.max(0, view.lastPrompt))) {
    if (!view.byRow.get(row.id)) continue;
    rows.set(row.id, row.index);
    // Two identical call IDs in different rows make a range unsafe too.
    if (row.blocks.every(block => block.type === 'tool_use' ? folds.has(`call:${block.id}`)
      : block.type !== 'tool_result' || folds.has(`call:${block.tool_use_id}`))) rangeRows.set(row.id, row.index);
  }
  return { folds, rows, rangeRows, history: historyIndex(view, folds, model) };
}

export function matchesOutgoing(targets, edit) {
  if (!targets) return false;
  if (edit.kind === 'checkpoint') return matchesHistory(targets.history, edit);
  if (edit.kind === 'fold') {
    const source = targets.folds.get(edit.id);
    return !!source && edit.witness === (edit.keepTrailingWhitespace ? source.trimmed : source.exact);
  }
  if (edit.kind === 'replace') return targets.rows.has(edit.id.split('/')[0]);
  if (edit.kind !== 'range') return false;
  const start = targets.rangeRows.get(edit.id);
  return start !== undefined && edit.rows.every((id, i) => targets.rangeRows.get(id) === start + i);
}

export function checkOutgoing(targets, edits) {
  if (!edits.length) return;
  if (!targets) throw new Error('No supported main Messages API request is available to verify these edits.');
  const missing = edits.filter(edit => !matchesOutgoing(targets, edit));
  if (missing.length) throw new Error(`Targets changed or are unavailable in the outgoing request: ${missing.map(edit => edit.id).join(', ')}. Preview again.`);
}
