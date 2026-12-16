const noticeKey = { plugin: 'self-edit-context', key: 'deliveryNotice' };

// Bind the observation to the accepted plan and its receipt. A restored plan
// has no edits but still has to reach a request before we report the restore.
export function deliveryFor(ledger, result) {
  if (!ledger.lastPlan) return undefined;
  const status = result.status === 'projected' ? 'sent' : result.status === 'original' ? 'restored' : 'not sent';
  return { plan: ledger.lastPlan, receipt: ledger.receipt, status, count: status === 'sent' ? ledger.edits.length : 0,
    savedChars: status === 'sent' ? result.savedChars : 0, ...(status === 'not sent' && { reason: result.status }) };
}

export async function reportDelivery($, owner, delivery) {
  if (!delivery || await $.session.id() !== owner) return;
  const { value, version } = await $.state.get(noticeKey);
  const { plan, status, count, savedChars } = delivery;
  if (value?.owner === owner && value.plan === plan && value.status === status) return;
  const claim = await $.state.set(noticeKey, { owner, plan, status }, { ifVersion: version, lasts: 'transcript' });
  if (!claim.isSet) return;
  let queued = false;
  try {
    let text = 'The provider received the original messages after the restore.';
    if (status === 'sent') text = `The provider accepted the request with ${count} context edit(s) sent. The serialized messages were ${savedChars} characters shorter (negative means longer).`;
    if (status === 'not sent') text = `Context edits were not sent or could not be confirmed: ${delivery.reason}. Check context_outline and preview again or restore stale edits. Do not count the estimated savings.`;
    const response = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } });
    queued = !response.deny;
  } finally {
    if (!queued) await $.state.set(noticeKey, null, { ifVersion: claim.version, lasts: 'transcript' });
  }
}
