import { fingerprint, hasReminder, plainText } from './transcript.js';
import { historyBudget } from './vision.js';

export const defaultHistoryTokens = 12000;
const boundary = { type: 'text', text: '[Earlier step summarized.]' };

// A step is one assistant reply plus ALL of its tool results. A human message
// can share the result row: only the matching result blocks belong to the step.
function closedStep(view, row) {
  if (!row || row.index >= view.boundary) return;
  const calls = [];
  const text = [];
  let thinking = 0;
  for (const block of row.blocks) {
    if (block.type === 'thinking' || block.type === 'redacted_thinking') thinking++;
    else if (plainText(block) && !hasReminder(block.text)) text.push(block.text);
    else if (block.type === 'tool_use' && block.id) calls.push(block.id);
    else return;
  }
  if (!text.length && !calls.length) return;
  const partner = calls.length ? view.rows[row.index + 1] : undefined;
  if (calls.length) {
    if (partner?.role !== 'user' || partner.blocks.filter(b => b.type === 'tool_result').length !== calls.length) return;
    if (!calls.every(id => view.calls.get(id)?.row === row && view.results.get(id)?.row === partner)) return;
  }
  return { calls, partner, thinking, key: fingerprint([text, calls]), stamp: [row.id, partner?.id ?? null] };
}

// Never retain request bodies, signed blocks or readable text in the tracker.
// System rows can be separate on the wire. Assistant ordinals and independent
// stamps let us bind the exact selection in both representations.
export function historySteps(view, folds) {
  return view.assistants.map(row => {
    const step = closedStep(view, row);
    if (!step) return;
    const pairs = step.calls.map(id => folds.get(`call:${id}`));
    if (pairs.some(pair => !pair)) return;
    const results = step.partner?.blocks.filter(b => b.type === 'tool_result') ?? [];
    const chars = JSON.stringify(view.messages[row.index]).length + JSON.stringify(results).length;
    return { ordinal: row.ordinal, key: step.key, stamp: step.stamp, pairs, thinking: step.thinking, chars };
  });
}

export function historyIndex(view, folds, model) {
  return { steps: historySteps(view, folds), ...historyBudget(view.messages, model) };
}

function uniqueSteps(steps) {
  const unique = new Map();
  for (const step of steps) {
    if (step) unique.set(step.key, unique.has(step.key) ? null : step);
  }
  return unique;
}

function samePair(local, sent) {
  // A reminder promoted to its own system message survives in place. Never
  // remove a wire result that still contains a reminder or any opaque media.
  if (sent.attached) return false;
  if (local.exact === sent.exact || local.attached && local.trimmed === sent.trimmed) return true;
  // This comparison selects a whole step only. Both original row stamps are
  // still required, separately, on apply and on every subsequent projection.
  return !!local.rendered && local.rendered === (local.attached ? sent.trimmed : sent.exact);
}

function selection(steps) {
  return { ordinals: steps.map(step => step.ordinal), proof: fingerprint(steps.map(step => step.stamp)) };
}

// Spend the budget on the newest work. Older protected steps can leave the
// history above target. New work can never enter an already previewed cut.
export function chooseHistory(localSteps, wire, options) {
  const available = uniqueSteps(localSteps);
  const sent = uniqueSteps(wire.steps);
  const session = [];
  const request = [];
  // Media is protected: every image stays, regardless of the chosen steps.
  const imageTokens = wire.images?.estimatedTokens ?? 0;
  const textBudget = (options.target - imageTokens) * 4;
  let remaining = wire.textChars + JSON.stringify(options.note).length;
  for (const step of wire.steps) {
    if (remaining <= textBudget) break;
    if (!step || !sent.get(step.key)) continue;
    const match = available.get(step.key);
    if (!match || match.ordinal <= (session.at(-1)?.ordinal ?? -1)) continue;
    if (!match.pairs.every((pair, i) => samePair(pair, step.pairs[i]))) continue;
    session.push(match);
    request.push(step);
    remaining -= step.chars;
  }
  if (!request.length) return;
  const stats = {
    steps: request.length,
    toolPairs: request.reduce((n, step) => n + step.pairs.length, 0),
    thinkingBlocks: request.reduce((n, step) => n + step.thinking, 0),
    targetHistoryTokens: options.target,
    estimatedHistoryTokens: imageTokens + Math.max(0, Math.ceil(remaining / 4)),
    images: wire.images,
  };
  return { local: selection(session), wire: selection(request), stats };
}

function matches(selection, at) {
  const { ordinals, proof } = selection;
  if (!ordinals.length || !ordinals.every((n, i) => Number.isInteger(n) && n > (ordinals[i - 1] ?? -1))) return false;
  const stamps = ordinals.map(n => at(n)?.stamp);
  return stamps.every(Boolean) && fingerprint(stamps) === proof;
}

export function matchesHistory(history, edit) {
  return !!history && matches(edit.wire, i => history.steps[i]);
}

export function retireSteps(view, cut, replace) {
  if (!matches(cut, i => closedStep(view, view.assistants[i]))) throw new Error('The checkpoint source changed. Preview it again.');
  for (const ordinal of cut.ordinals) {
    const row = view.assistants[ordinal];
    const partner = view.rows[row.index + 1];
    // A system group must precede an assistant, never a user. Keep a small
    // assistant boundary for a correction or prompt after a summarized step.
    const keep = partner?.role === 'user' && (partner.blocks.some(block => block.type !== 'tool_result')
      || view.rows[row.index + 2]?.role === 'user');
    row.blocks.forEach((_, i) => replace(row, i, keep && i === 0 ? boundary : null));
    if (!row.blocks.some(block => block.type === 'tool_use')) continue;
    partner.blocks.forEach((block, i) => {
      if (block.type === 'tool_result') replace(partner, i, null);
    });
  }
}

export function archivedBy(view, row, block, edits) {
  const assistant = block.type === 'tool_result' ? view.rows[row.index - 1] : row;
  if (assistant?.role !== 'assistant') return;
  return edits.find(edit => edit.kind === 'checkpoint' && edit.local.ordinals.includes(assistant.ordinal));
}
