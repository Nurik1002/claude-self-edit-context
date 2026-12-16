const noticeKey = { plugin: 'self-edit-context', key: 'deliveryNotice' };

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
export async function previousNotice($, request) {
  const { owner, delivery } = request;
  const { value, version } = await $.state.get(noticeKey);
  const { plan, receipt, status } = delivery;
  if (value?.owner !== owner || value.plan !== plan || value.status !== status) return { reported: false, version };
  // A 0.2.x notice already announced this outcome. Repeating it would consume
  // the first checkpoint reminder on upgrade. It has no bound token counts.
  if (value.receipt === undefined) return { reported: true, version };
  const reported = value.receipt === receipt;
  if (reported && value.measurement) {
    delivery.measurement = value.measurement;
    // A streaming apply can save the ledger before its usage arrives. On
    // resume, only this receipt's confirmed notice can fill in that baseline.
    if (value.model) request.baseline ??= { model: value.model, inputTokens: value.measurement.beforeInputTokens };
  }
  return { reported, version };
}

export async function reportDelivery($, request) {
  const { owner, delivery } = request;
  if (!delivery || await $.session.id() !== owner) return;
  const { reported, version } = await previousNotice($, request);
  if (reported) return;
  const { plan, receipt, status } = delivery;
  const measured = measurement(request);
  if (measured) delivery.measurement = measured;
  const record = { owner, plan, receipt, status, ...(measured && { measurement: measured, model: request.usage.model }) };
  const claim = await $.state.set(noticeKey, record, { ifVersion: version, lasts: 'transcript' });
  if (!claim.isSet) return;
  let queued = false;
  try {
    const response = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: notice(delivery) }] } });
    queued = !response.deny;
  } finally {
    if (!queued) await $.state.set(noticeKey, null, { ifVersion: claim.version, lasts: 'transcript' });
  }
  return true;
}
