import { maxRangeNoteChars } from './edits.js';

const key = { plugin: 'self-edit-context', key: 'threshold' };

// The provider reports each part of this one request's input separately.
// Output, session totals, and cache lifetime breakdowns do not belong here.
export function inputTokens(usage) {
  if (!usage) return 0;
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
  if (!parts.every(n => Number.isSafeInteger(n) && n >= 0)) return 0;
  return parts.reduce((total, part) => total + part, 0);
}

// A confirmed edit can save a lot without reaching the normal low-water mark.
// Use its first measured result, once per apply, even after a session resume.
function readyAfterCut({ delivery, baseline, usage }, previous, threshold, gap) {
  if (delivery?.status !== 'sent' || !delivery.receipt || delivery.receipt === previous.receipt) return false;
  if (!delivery.measurement || !baseline?.model || baseline.model !== usage.model) return false;
  const { beforeInputTokens: before, afterInputTokens: after } = delivery.measurement;
  if (before < threshold || after <= threshold - gap || after >= before) return false;
  // A small dip or a still-high request needs real growth before another cycle.
  return (after < threshold && before - after >= gap) || usage.inputTokens - after >= gap;
}

export async function checkThreshold($, request, { threshold, target, handled, stopReason }) {
  const tokens = request.usage?.inputTokens;
  if (!tokens || !Number.isSafeInteger(threshold) || threshold <= 0) return;
  const owner = await $.session.id();
  if (owner !== request.owner) return;

  const { version, value } = await $.state.get(key);
  const previous = value?.owner === owner && value.threshold === threshold && value.strategy === 'checkpoint' ? value : null;
  const options = { ifVersion: version, lasts: 'transcript' };
  const gap = Math.ceil(threshold / 5);
  if (tokens <= threshold - gap) {
    if (previous) await $.state.set(key, null, options);
    return;
  }

  const crossing = tokens >= threshold && (!previous || readyAfterCut(request, previous, threshold, gap));
  if (!crossing && !previous?.retryAt) return;
  const receipt = crossing ? request.delivery?.receipt : previous.receipt;
  const latch = { owner, threshold, strategy: 'checkpoint', ...(receipt && { receipt }) };
  // A deliberate restore can take the request straight back above the trigger.
  // Don't undo the user's choice or nag after a context tool already ran.
  if (handled) {
    await $.state.set(key, latch, options);
    return;
  }
  if (!crossing) {
    if (tokens < threshold || !request.targets) return;
    if (stopReason !== 'end_turn' && tokens < previous.retryAt) return;
  } else if (request.targets) {
    latch.retryAt = tokens + gap;
  }

  const claim = await $.state.set(key, latch, options);
  if (!claim.isSet) return;
  let queued = false;
  try {
    const action = request.targets
      ? `Call context_outline with limit:1. Make one cumulative checkpoint targeting ${target} history tokens. Use edit_context with dryRun:true, operations:[{"checkpoint":"your summary"}]. Use at most ${maxRangeNoteChars} characters for the summary. Cover earlier notes, decisions, exact paths, checks, constraints, open work and next steps. Check the preview, then apply its plan separately if useful. Recover details with context_outline search and context_read source:original. Continue the task after delivery. If there is no useful plan, continue without retrying.`
      : 'Target verification is unavailable for this request. Continue the task without retrying edits on it.';
    const lead = crossing ? 'This request reached the self-edit threshold.' : 'If you deferred the checkpoint, do it at the next safe break.';
    const text = `${lead} ${tokens} input tokens (threshold: ${threshold}). ${action}`;
    const response = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } });
    queued = !response.deny;
  } finally {
    // If the host refused the reminder, let a later step try again.
    if (!queued) await $.state.set(key, previous, { ifVersion: claim.version, lasts: 'transcript' });
  }
}
