const key = { plugin: 'self-edit-context', key: 'threshold' };

// The provider reports each part of this one request's input separately.
// Output, session totals, and cache lifetime breakdowns do not belong here.
function inputTokens(usage) {
  if (!usage) return 0;
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
  if (!parts.every(n => Number.isSafeInteger(n) && n >= 0)) return 0;
  return parts.reduce((total, part) => total + part, 0);
}

export async function checkThreshold($, usage, threshold, request) {
  const tokens = inputTokens(usage);
  if (!tokens || !Number.isSafeInteger(threshold) || threshold <= 0) return;
  const owner = await $.session.id();
  if (owner !== request.owner) return;

  const { version, value } = await $.state.get(key);
  const notified = value?.owner === owner && value.threshold === threshold;
  if (tokens < threshold) {
    if (notified) await $.state.set(key, null, { ifVersion: version, lasts: 'transcript' });
    return;
  }
  if (notified) return;

  const claim = await $.state.set(key, { owner, threshold }, { ifVersion: version, lasts: 'transcript' });
  if (!claim.isSet) return;
  let queued = false;
  try {
    const action = request.targets
      ? 'Call context_outline. Choose finished results from candidates[].fold. Preview them in one edit_context batch with short notes. Check skipped and resultOnly, then apply the plan if useful. Keep decisions, paths, checks and open work. Check delivery and continue the task. If no safe candidate exists, continue without editing.'
      : 'Target verification is unavailable for this request. Continue the task without retrying edits on it.';
    const text = `This request used ${tokens} input tokens and reached the ${threshold}-token self-edit threshold. ${action}`;
    const response = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } });
    queued = !response.deny;
  } finally {
    // If the host refused the reminder, let a later step try again.
    if (!queued) await $.state.set(key, null, { ifVersion: claim.version, lasts: 'transcript' });
  }
}
