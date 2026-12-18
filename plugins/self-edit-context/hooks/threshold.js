import { maxCheckpointChars } from './edits.js';

// The provider reports each part of this one request's input separately.
// Output, session totals, and cache lifetime breakdowns do not belong here.
export function inputTokens(usage) {
  if (!usage) return 0;
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
  if (!parts.every(n => Number.isSafeInteger(n) && n >= 0)) return 0;
  const total = parts.reduce((n, part) => n + part, 0);
  return Number.isSafeInteger(total) ? total : 0;
}

// A server-side tool such as Advisor can run several model passes. Its usage
// total is billable work, whereas only the last executor saw the live window.
export function stepInput({ usage, serverToolUses, stopReason }) {
  if (!usage || stopReason === null) return 0;
  const passes = usage.iterations;
  if (Array.isArray(passes) && passes.length) {
    return inputTokens(passes.findLast(pass => pass?.type === 'message'));
  }
  return serverToolUses?.length ? 0 : inputTokens(usage);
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

function reminder(request, target, record, rollback, followUp = false) {
  const action = request.targets
    ? `Call context_outline with limit:1. Make one cumulative checkpoint targeting ${target} history tokens. Use edit_context with dryRun:true, operations:[{"checkpoint":"your summary"}]. Aim for 4000–6000 characters, at most ${maxCheckpointChars}. Cover earlier notes, decisions, exact paths, checks, constraints, open work and next steps. Check the preview, then apply its plan separately if useful. Recover details with context_outline search and context_read source:original. Continue the task after delivery. If there is no useful plan, continue without retrying.`
    : 'Target verification is unavailable for this request. Continue the task without retrying edits on it.';
  const lead = followUp ? 'If you deferred the checkpoint, do it at the next safe break.' : 'This request reached the self-edit threshold.';
  return { record, rollback, text: `${lead} ${request.usage.inputTokens} input tokens (threshold: ${record.threshold}). ${action}` };
}

function recoveryPoint(request, previous, attempted, gap) {
  const { delivery, usage, baseline } = request;
  if (previous.recovered) return;
  if (previous.model && usage.model && previous.model !== usage.model) return usage.inputTokens + gap;
  if (previous.recoveryAt) return previous.recoveryAt;
  if (attempted) return usage.inputTokens + gap;
  // Old latches had no model or growth baseline. Keep a usable measurement
  // when one exists; otherwise allow one recovery well above the threshold.
  if (previous.model === undefined && !previous.retryAt && delivery?.status !== 'restored') {
    if (delivery?.measurement && baseline?.model === usage.model && delivery.receipt !== previous.receipt) return;
    return previous.threshold + gap;
  }
}

export function thresholdUpdate(request, value, options) {
  const { threshold, target, handled, stopReason, attempted, reported } = options;
  const { owner, usage, continuation, delivery } = request;
  const previous = value?.owner === owner && value.threshold === threshold && value.strategy === 'checkpoint' ? value : null;
  const gap = Math.ceil(threshold / 5);
  const high = usage.inputTokens >= threshold;
  if (!continuation && usage.inputTokens <= threshold - gap) return previous ? { record: null } : undefined;

  const cycle = { owner, threshold, strategy: 'checkpoint', model: usage.model ?? null };
  const latch = delivery?.receipt ? { ...cycle, receipt: delivery.receipt } : cycle;
  if (reported && delivery?.status === 'restored') return { record: { ...latch, recovered: true } };
  if (reported && delivery?.status === 'sent') {
    if (!previous && !high) return;
    // If the model changed between apply and delivery, start measuring growth
    // here. Only comparable counts can qualify through readyAfterCut.
    if (!delivery.measurement) return { record: { ...latch, recoveryAt: usage.inputTokens + gap } };
    return { record: cycle };
  }
  if (high && !continuation && (!previous || readyAfterCut(request, previous, threshold, gap))) {
    if (handled) return { record: attempted ? { ...latch, recoveryAt: usage.inputTokens + gap } : latch };
    if (request.targets) latch.retryAt = usage.inputTokens + gap;
    return reminder(request, target, latch, previous);
  }
  if (!previous) return;
  const recoveryAt = recoveryPoint(request, previous, attempted, gap);
  if (recoveryAt) {
    if (high && !handled && !continuation && request.targets && usage.inputTokens >= recoveryAt) {
      return reminder(request, target, { ...latch, recovered: true }, previous);
    }
    if (recoveryAt !== previous.recoveryAt || previous.model !== cycle.model) {
      return { record: { ...cycle, ...(previous.receipt && { receipt: previous.receipt }), recoveryAt } };
    }
    return;
  }
  if (!previous.retryAt) return;
  if (handled) return { record: latch };
  if (continuation || !high || !request.targets) return;
  if (stopReason !== 'end_turn' && usage.inputTokens < previous.retryAt) return;
  return reminder(request, target, latch, previous, true);
}
