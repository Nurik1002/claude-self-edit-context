const key = { plugin: 'self-edit-context', key: 'threshold' };

// The provider reports each part of this one request's input separately.
// Output, session totals, and cache lifetime breakdowns do not belong here.
export function inputTokens(usage) {
  if (!usage) return 0;
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
  if (!parts.every(n => Number.isSafeInteger(n) && n >= 0)) return 0;
  return parts.reduce((total, part) => total + part, 0);
}

export async function checkThreshold($, request, { threshold, target, handled, stopReason }) {
  const tokens = request.usage?.inputTokens;
  if (!tokens || !Number.isSafeInteger(threshold) || threshold <= 0) return;
  const owner = await $.session.id();
  if (owner !== request.owner) return;

  const { version, value } = await $.state.get(key);
  const notified = value?.owner === owner && value.threshold === threshold && value.strategy === 'checkpoint';
  const options = { ifVersion: version, lasts: 'transcript' };
  if (tokens <= threshold * 0.8) {
    if (notified) await $.state.set(key, null, options);
    return;
  }

  const latch = { owner, threshold, strategy: 'checkpoint' };
  // A deliberate restore can take the request straight back above the trigger.
  // Don't undo the user's choice or nag after a context tool already ran.
  if (handled) {
    if (notified ? value.retryAt : tokens >= threshold) await $.state.set(key, latch, options);
    return;
  }
  if (tokens < threshold) return;
  if (notified) {
    if (!value.retryAt || !request.targets) return;
    if (stopReason !== 'end_turn' && tokens < value.retryAt) return;
  } else if (request.targets) {
    latch.retryAt = tokens + Math.ceil(threshold * 0.2);
  }

  const claim = await $.state.set(key, latch, options);
  if (!claim.isSet) return;
  let queued = false;
  try {
    const action = request.targets
      ? `Call context_outline with limit:1. Make one cumulative checkpoint targeting ${target} history tokens. Use edit_context with dryRun:true, operations:[{"checkpoint":"your summary"}]. Cover earlier notes, decisions, exact paths, checks, constraints, open work and next steps. Check the preview, then apply its plan separately if useful. Recover details with context_outline search and context_read source:original. Continue the task after delivery. If there is no useful plan, continue without retrying.`
      : 'Target verification is unavailable for this request. Continue the task without retrying edits on it.';
    const lead = notified ? 'If you deferred the checkpoint, do it at the next safe break.' : 'This request reached the self-edit threshold.';
    const text = `${lead} ${tokens} input tokens (threshold: ${threshold}). ${action}`;
    const response = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } });
    queued = !response.deny;
  } finally {
    // If the host refused the reminder, let a later step try again.
    if (!queued) await $.state.set(key, notified ? value : null, { ifVersion: claim.version, lasts: 'transcript' });
  }
}
