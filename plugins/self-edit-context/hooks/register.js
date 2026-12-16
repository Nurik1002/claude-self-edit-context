import { deliveryFor, reportDelivery } from './delivery.js';
import { compilePlan, project } from './edits.js';
import { outline, readPage } from './inspect.js';
import { checkOutgoing, matchesOutgoing, outgoingTargets } from './outgoing.js';
import { editInput, outlineInput, readInput } from './schema.js';
import { checkThreshold } from './threshold.js';
import { indexMessages } from './transcript.js';
import { hasReceipt, mainRequest, projectRequest, withBody } from './transport.js';

const ledgerKey = { plugin: 'self-edit-context', key: 'ledger' };
const unseen = 'no supported main request seen';

async function loadLedger($) {
  const owner = await $.session.id();
  const { value, version } = await $.state.get(ledgerKey);
  const empty = { owner, receipt: null, lastPlan: null, pending: null, edits: [] };
  return { version, ledger: value?.owner === owner ? value : empty };
}

async function saveLedger($, version, ledger) {
  if (JSON.stringify(ledger).length > 95000) throw new Error('Plan exceeds session storage. Use a smaller batch.');
  const saved = await $.state.set(ledgerKey, ledger, { ifVersion: version, lasts: 'transcript' });
  if (!saved.isSet) throw new Error('A concurrent edit won. Read the outline and preview again.');
}

function lastDelivery(ledger, observed) {
  const delivery = observed?.delivery;
  return delivery && delivery.plan === ledger.lastPlan && delivery.receipt === ledger.receipt ? delivery : undefined;
}

function activeView(view, ledger, delivery) {
  if (!ledger.edits.length) return { edits: [] };
  if (!hasReceipt(view, ledger.receipt, ledger.lastPlan)) return { edits: [], warning: 'Apply receipt absent from current history.' };
  if (delivery?.status !== 'sent') return { edits: [], warning: delivery?.reason ?? 'Delivery not yet confirmed.' };
  try {
    project(view, ledger.edits);
    return { edits: ledger.edits };
  } catch (error) {
    return { edits: [], warning: error.message };
  }
}

async function inspectTool($, event, read, tracker) {
  const { ledger } = await loadLedger($);
  const view = indexMessages(await $.session.messages({ as: 'api' }));
  const observed = tracker.current?.owner === ledger.owner ? tracker.current : undefined;
  const delivery = lastDelivery(ledger, observed);
  const active = activeView(view, ledger, delivery);
  if (read) {
    if (!['working', 'original'].includes(event.source ?? 'working')) throw new Error('Unknown read source.');
    return readPage(view, event.source === 'original' ? [] : active.edits, event.id, event.offset);
  }
  return {
    transport: observed?.status ?? unseen, delivery,
    warning: active.warning, active: ledger.edits.map(edit => edit.id), pending: ledger.pending?.id ?? null,
    ...outline(view, active.edits, event.start, event.limit),
  };
}

async function editTool($, event, tracker) {
  const { ledger, version } = await loadLedger($);
  const callId = event.tool_use_id;
  if (typeof callId !== 'string' || !callId) throw new Error('Missing engine tool call ID.');
  const view = indexMessages(await $.session.messages({ as: 'api' }));
  const observed = tracker.current?.owner === ledger.owner ? tracker.current : undefined;
  if (event.apply !== undefined) {
    if (event.operations !== undefined || event.dryRun !== undefined) throw new Error('Apply takes only the plan ID.');
    if (typeof event.apply !== 'string') throw new Error('Expected a plan ID.');
    const retry = ledger.lastPlan === event.apply;
    if (retry && hasReceipt(view, ledger.receipt, event.apply)) {
      return { status: 'already accepted', plan: event.apply };
    }
    if (!retry && ledger.pending?.id !== event.apply) throw new Error('Unknown or superseded plan. Preview again.');
    const edits = retry ? ledger.edits : ledger.pending.edits;
    checkOutgoing(observed?.targets, edits);
    project(view, edits);
    // An interrupted call may have saved state before its result entered the chat.
    // A retry can supply the missing receipt without applying an edit twice.
    await saveLedger($, version, { ...ledger, edits, receipt: callId, lastPlan: event.apply, pending: retry ? ledger.pending : null });
    return { status: retry ? 'already accepted' : 'accepted for the next matching request', active: edits.map(edit => edit.id) };
  }
  if (event.dryRun !== true) throw new Error('Preview with dryRun:true and operations, then apply the returned plan ID.');
  const draft = compilePlan(view, ledger.edits, event.operations);
  if (!observed?.targets) checkOutgoing(undefined, draft);
  const skipped = [];
  const edits = draft.filter(edit => {
    if (edit.kind !== 'fold' || matchesOutgoing(observed.targets, edit)) return true;
    skipped.push({ id: edit.id, reason: 'Tool call or result changed, is missing, or is not finished in the outgoing request.' });
    return false;
  });
  if (skipped.length && !edits.length && !event.operations.some(op => 'restore' in op)) {
    if (ledger.pending) await saveLedger($, version, { ...ledger, pending: null });
    return { error: 'No proposed fold matched the outgoing request. Nothing was applied.', skipped, savedChars: 0 };
  }
  checkOutgoing(observed?.targets, edits);
  if (edits.some(edit => ledger.edits.includes(edit)) && !hasReceipt(view, ledger.receipt, ledger.lastPlan)) {
    throw new Error('Apply receipt absent from current history. Preview restore:all first.');
  }
  const active = activeView(view, ledger, lastDelivery(ledger, observed));
  const before = project(view, active.edits);
  const after = project(view, edits);
  const savedChars = JSON.stringify(before).length - JSON.stringify(after).length;
  const id = `plan:${callId}`;
  await saveLedger($, version, { ...ledger, pending: { id, edits } });
  return { plan: id, activeAfter: edits.map(edit => edit.id), skipped, savedChars, estimatedTokensSaved: Math.round(savedChars / 4),
    cache: 'Editing an older message can invalidate the cached prefix from that point.' };
}

async function toolResult($, event, action, tracker) {
  if (event.agentId !== undefined) return { deny: 'Context tools are for the main conversation only.' };
  try {
    const result = action === 'edit' ? await editTool($, event, tracker) : await inspectTool($, event, action === 'read', tracker);
    return { result: JSON.stringify(result) };
  } catch (error) {
    return { result: JSON.stringify({ error: error.message }) };
  }
}

async function send($, event, next, tracker) {
  const body = mainRequest(event, next.origin.plugin);
  if (!body) return next(event);
  const sequence = ++tracker.sequence;
  let outgoing = event;
  let ledger, targets, result;
  try {
    ({ ledger } = await loadLedger($));
    const view = indexMessages(body.messages);
    targets = outgoingTargets(view);
    result = projectRequest(body, view, ledger);
    if (result.body !== undefined) outgoing = withBody(event, result.body);
  } catch (error) {
    result = { status: `original; ${error.message}` };
  }
  let status;
  try {
    const response = await next(outgoing);
    status = response?.value?.status;
    return response;
  } finally {
    if (sequence === tracker.sequence) {
      if (!(status >= 200 && status < 300)) result = { status: status ? `provider returned HTTP ${status}` : 'provider response unavailable' };
      tracker.current = { owner: ledger?.owner, targets, status: result.status, delivery: ledger && deliveryFor(ledger, result) };
    }
  }
}

export function register(on, options = {}) {
  const threshold = options.threshold_tokens ?? 500000;
  const tracker = { sequence: 0, current: null };
  on('session.start', async ($, e, next) => {
    await $.tool.register({ name: 'context_outline', isDeferred: false, isReadOnly: true, isConcurrencySafe: true,
      description: 'List context IDs, accepted edits and confirmed delivery on the last main request. Page with start/limit before editing.', inputSchema: outlineInput });
    await $.tool.register({ name: 'context_read', isDeferred: false, isReadOnly: true, isConcurrencySafe: true,
      description: 'Read a row, block or completed call result in 4000-character pages. Set source to original to recover folded detail.', inputSchema: readInput });
    await $.tool.register({ name: 'edit_context', isDeferred: false,
      description: 'Shorten finished work. Keep decisions, paths, checks and open work in the note. Preview fold, foldRange, text replacement or restore with dryRun:true. Check skipped IDs and apply the verified plan separately. Delivery is confirmed on the next main request. Restore by ID or use restore:"all".', inputSchema: editInput });
    return next(e);
  });
  on('tool.offer', { tool: /^mcp__self-edit-context__(context_outline|context_read|edit_context)$/ },
    ($, e, next) => e.agentId === undefined ? next(e) : { isOffered: false });
  on('tool.run', { tool: 'mcp__self-edit-context__context_outline' }, ($, e) => toolResult($, e, 'outline', tracker));
  on('tool.run', { tool: 'mcp__self-edit-context__context_read' }, ($, e) => toolResult($, e, 'read', tracker));
  on('tool.run', { tool: 'mcp__self-edit-context__edit_context' }, ($, e) => toolResult($, e, 'edit', tracker));
  on('http.fetch', ($, e, next) => send($, e, next, tracker));
  on('turn.step', async function* ($, e, next) {
    const before = tracker.current;
    const result = yield* next(e);
    if (e.agentId !== undefined) return result;
    try {
      if (tracker.current === before) {
        // No eligible request on this main step: don't display a previous
        // request's folds as if they had reached the current model.
        const { ledger } = await loadLedger($);
        tracker.current = { owner: ledger.owner, status: unseen, delivery: deliveryFor(ledger, { status: unseen }) };
      } else if (tracker.current?.targets) {
        await checkThreshold($, result.usage, threshold, tracker.current.owner);
      }
      if (tracker.current) await reportDelivery($, tracker.current.owner, tracker.current.delivery);
    } catch {
      // Optional self-editing must never interrupt the user's model response.
    }
    return result;
  });
}
