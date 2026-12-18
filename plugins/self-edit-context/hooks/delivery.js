// Bind the observation to the accepted plan and its receipt. A restored plan
// has no edits but still has to reach a request before we report the restore.
export function deliveryFor(ledger, result) {
  if (!ledger.lastPlan) return undefined;
  const status = result.status === 'projected' ? 'sent' : result.status === 'original' ? 'restored' : 'not sent';
  return { plan: ledger.lastPlan, receipt: ledger.receipt, status, count: status === 'sent' ? ledger.edits.length : 0,
    savedChars: status === 'sent' ? result.savedChars : 0, ...(status === 'not sent' && { reason: result.status }) };
}

function measurement(request) {
  const { baseline, usage, delivery } = request;
  if (delivery.status === 'not sent' || !baseline?.inputTokens || !usage?.inputTokens) return;
  if (!baseline.model || baseline.model !== usage.model) return;
  return { beforeInputTokens: baseline.inputTokens, afterInputTokens: usage.inputTokens,
    netInputTokensSaved: baseline.inputTokens - usage.inputTokens };
}

function notice(delivery) {
  if (delivery.status === 'not sent') return `Context edits were not sent or could not be confirmed: ${delivery.reason}. Check context_outline or restore stale edits. Do not count the estimated savings.`;
  const result = delivery.status === 'sent'
    ? `The provider accepted the request with ${delivery.count} context edit(s) sent.`
    : 'The provider received the original messages after the restore.';
  const measured = delivery.measurement;
  if (!measured) return `${result} No comparable input token counts are available. Serialized character change: ${delivery.savedChars} saved.`;
  return `${result} Measured input: ${measured.beforeInputTokens} → ${measured.afterInputTokens} tokens, including new activity. Continue the task. Use context_outline search and context_read source:original for exact details.`;
}

// A tool can start while the response is still streaming. Give an early
// outline the same confirmed measurement as the last delivery notice.
export function previousNotice(request, value) {
  const { owner, delivery } = request;
  const { plan, receipt, status } = delivery;
  if (value?.owner !== owner || value.plan !== plan) return false;
  // A 0.2.x notice already announced this outcome. Repeating it would consume
  // the first checkpoint reminder on upgrade. It has no bound token counts.
  if (value.receipt === undefined) return value.status === status;
  if (value.receipt !== receipt) return false;
  if (status !== 'not sent' && value.measurement) {
    delivery.measurement = value.measurement;
    // A streaming apply can save the ledger before its usage arrives. On
    // resume, only this receipt's confirmed notice can fill in that baseline.
    if (value.model) request.baseline ??= { model: value.model, inputTokens: value.measurement.beforeInputTokens };
  }
  return value.status === status && !value.pending;
}

export function deliveryNotice(request, previous) {
  if (previousNotice(request, previous)) return;
  const { owner, delivery } = request;
  const { plan, receipt, status } = delivery;
  const confirmed = previous?.owner === owner && previous.plan === plan && previous.receipt === receipt
    && (previous.confirmed || previous.status === 'sent' || previous.status === 'restored');
  // A rate limit or interrupted response says nothing about a prior delivery.
  if (confirmed && request.transient) return;
  const success = status !== 'not sent';
  const measured = confirmed ? previous.measurement : measurement(request);
  if (success && measured) delivery.measurement = measured;
  const record = { owner, plan, receipt, status, confirmed: !!confirmed || success,
    ...(measured && { measurement: measured, model: confirmed ? previous.model : request.usage.model }) };
  // A repaired source restores the existing receipt. It is not a new edit.
  if (confirmed && success && previous.status === 'not sent') return { record };
  return { record, text: notice(delivery) };
}
