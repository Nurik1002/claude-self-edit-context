import { deliveryFor, deliveryNotice, previousNotice } from './delivery.js';
import { project } from './edits.js';
import { defaultHistoryTokens } from './history.js';
import { outline, readPage, searchOriginals } from './inspect.js';
import { matchesRecentExchange } from './main-step.js';
import { checkOutgoing, outgoingTargets } from './outgoing.js';
import { candidates, previewPlan } from './preview.js';
import { editInput, outlineInput, readInput, toolNames } from './schema.js';
import { stepInput, thresholdUpdate } from './threshold.js';
import { indexMessages } from './transcript.js';
import { checkpointAnchor, hasReceipt, mainRequest, projectRequest, withBody } from './transport.js';

const ledgerKey = { plugin: 'self-edit-context', key: 'ledger' };
const noticeKey = { plugin: 'self-edit-context', key: 'deliveryNotice' };
const thresholdKey = { plugin: 'self-edit-context', key: 'threshold' };
const unseen = 'no supported main request seen';
const continued = 'Thread continuation: edits deferred until the next verified full request. Continue the task.';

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
    checkpointAnchor(view, ledger.edits);
    project(view, ledger.edits);
    return { edits: ledger.edits };
  } catch (error) {
    return { edits: [], warning: error.message };
  }
}

async function historyMeter($, request, targetTokens) {
  const reading = { targetTokens, inputTokens: request?.usage?.inputTokens };
  if (!request?.accepted) return reading;
  reading.images = request.targets?.history.images;
  if (request.unmeasured) return { ...reading, source: 'Final model pass input unavailable.' };
  try {
    // The summary breakdown is local. Never issue token-count requests.
    const usage = await $.session.usage({ breakdown: 'summary' });
    if (!reading.inputTokens && usage.context.tokens) {
      reading.inputTokens = usage.context.tokens;
      reading.source = 'last reported session input';
    }
    const categories = usage.context.breakdown?.categories;
    const setup = categories?.filter(row => row.kind === 'used' && row.id && row.id !== 'messages');
    if (reading.inputTokens && setup?.length) {
      reading.estimatedSetupTokens = setup.reduce((n, row) => n + row.tokens, 0);
      reading.estimatedHistoryTokens = Math.max(0, reading.inputTokens - reading.estimatedSetupTokens);
    }
  } catch {
    // The provider total is still useful when the host has no breakdown.
  }
  return reading;
}

async function inspectTool($, event, read, tracker) {
  const { ledger } = await loadLedger($);
  const view = indexMessages(await $.session.messages({ as: 'api' }));
  if (!read && event.search !== undefined) return searchOriginals(view, event.search, event.start, event.limit);
  const observed = tracker.current?.owner === ledger.owner ? tracker.current : undefined;
  const delivery = lastDelivery(ledger, observed);
  const active = activeView(view, ledger, delivery);
  if (read) {
    if (!['working', 'original'].includes(event.source ?? 'working')) throw new Error('Unknown read source.');
    return readPage(view, event.source === 'original' ? [] : active.edits, event.id, event.offset);
  }
  if (delivery && !delivery.measurement && !observed.usage?.inputTokens) {
    const { value } = await $.state.get(noticeKey);
    previousNotice(observed, value);
  }
  return {
    transport: observed?.status ?? unseen, verification: observed?.verification, delivery,
    history: await historyMeter($, observed, tracker.target),
    warning: observed?.continuation ? continued : active.warning, active: ledger.edits.map(edit => edit.id), pending: ledger.pending?.id ?? null,
    candidates: candidates(view, ledger.edits, observed?.targets),
    ...outline(view, active.edits, event.start, event.limit),
  };
}

async function checkpointDirectory($) {
  try {
    const [root, cwd] = await Promise.all([$.session.root(), $.session.cwd()]);
    if (root === cwd) return root;
  } catch {
    // No host directory proof: only exact Bash inputs can match.
  }
}

async function editTool($, event, tracker) {
  const { ledger, version } = await loadLedger($);
  const callId = event.tool_use_id;
  if (typeof callId !== 'string' || !callId) throw new Error('Missing engine tool call ID.');
  const observed = tracker.current?.owner === ledger.owner ? tracker.current : undefined;
  if (observed?.continuation) return { deferred: true, status: continued };
  const view = indexMessages(await $.session.messages({ as: 'api' }));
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
    checkpointAnchor(view, edits);
    project(view, edits);
    // An interrupted call may have saved state before its result entered the chat.
    // A retry can supply the missing receipt without applying an edit twice.
    const usage = observed?.usage;
    await saveLedger($, version, { ...ledger, edits, receipt: callId, lastPlan: event.apply, baseline: usage?.inputTokens ? usage : null,
      checkpointed: ledger.checkpointed || edits.some(edit => edit.kind === 'checkpoint'),
      pending: retry ? ledger.pending : null });
    // If this tool ran before turn.step finished, its exact request's usage
    // will be filled in later. Never substitute an unrelated prior step.
    tracker.applied = { owner: ledger.owner, receipt: callId, usage };
    return { status: retry ? 'already accepted' : 'accepted for the next matching request', active: edits.map(edit => edit.id) };
  }
  if (event.dryRun !== true) throw new Error('Preview with dryRun:true and operations, then apply the returned plan ID.');
  const directory = event.operations?.[0]?.checkpoint !== undefined ? await checkpointDirectory($) : undefined;
  const preview = previewPlan(view, ledger.edits, event.operations, observed?.targets, { callId, directory, target: tracker.target });
  if (!preview.edits) {
    if (ledger.pending) await saveLedger($, version, { ...ledger, pending: null });
    return preview;
  }
  const { edits, skipped, resultOnly, checkpoint } = preview;
  const retained = edits.some(edit => ledger.edits.some(old => old.id === edit.id));
  if (retained && !hasReceipt(view, ledger.receipt, ledger.lastPlan)) {
    throw new Error('Apply receipt absent from current history. Preview restore:all first.');
  }
  const active = activeView(view, ledger, lastDelivery(ledger, observed));
  const before = project(view, active.edits);
  const after = project(view, edits);
  const savedChars = JSON.stringify(before).length - JSON.stringify(after).length;
  if (checkpoint && savedChars <= 0) {
    if (ledger.pending) await saveLedger($, version, { ...ledger, pending: null });
    return { status: 'No further reduction available. Continue the task.', savedChars: 0 };
  }
  const id = `plan:${callId}`;
  await saveLedger($, version, { ...ledger, pending: { id, edits } });
  return { plan: id, activeAfter: edits.map(edit => edit.id), checkpoint, skipped, resultOnly, savedChars, estimatedTokensSaved: Math.round(savedChars / 4),
    cache: 'Editing an older message can invalidate the cached prefix from that point.' };
}

async function toolResult($, event, tracker) {
  try {
    const result = event.tool === 'mcp__self-edit-context__edit_context'
      ? await editTool($, event, tracker)
      : await inspectTool($, event, event.tool === 'mcp__self-edit-context__context_read', tracker);
    return { result: JSON.stringify(result) };
  } catch (error) {
    return { result: JSON.stringify({ error: error.message }) };
  }
}

async function retryView($, messages, steps, step) {
  try {
    const recent = await $.session.messages({ last: 16 });
    if (steps.size !== 1 || !steps.has(step) || step.answered) return;
    const view = indexMessages(messages);
    if (matchesRecentExchange(view, recent)) return view;
  } catch {
    // A missing or unreadable exchange cannot establish a main request.
  }
}

async function send($, event, next, tracker) {
  const steps = [...tracker.steps];
  if (next.origin.agentId !== undefined || steps.some(step => !step.main)) return next(event);
  const step = steps.length === 1 ? steps[0] : undefined;
  const request = mainRequest(event, next.origin.plugin, step);
  if (!request) return next(event);
  if (request.continuation) {
    // The server owns the prefix. Drop any prior targets before the engine
    // can start a tool, and leave both the body and the receipt untouched.
    const current = { owner: step.owner, continuation: true, status: continued, usage: { model: step.model } };
    tracker.sequence++;
    tracker.current = current;
    const response = await next(event);
    const status = response?.value?.status;
    current.accepted = status >= 200 && status < 300;
    if (current.accepted) step.answered = true;
    return response;
  }
  const matched = request.retry && await retryView($, request.body.messages, tracker.steps, step);
  if (request.retry && !matched) return next(event);
  const sequence = ++tracker.sequence;
  let outgoing = event;
  let ledger, targets, result;
  try {
    ({ ledger } = await loadLedger($));
    if (step?.owner && ledger.owner !== step.owner) return next(event);
    if (request.unavailable) throw new Error(request.unavailable);
    const { body } = request;
    const view = matched || indexMessages(body.messages);
    targets = outgoingTargets(view, body.model);
    if (ledger.receipt && tracker.rejected === ledger.receipt) throw new Error('The provider rejected this edit. Restore or preview a new plan.');
    result = projectRequest(body, view, ledger);
    if (result.body !== undefined) outgoing = withBody(event, result);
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
      const accepted = status >= 200 && status < 300;
      if (step && accepted) step.answered = true;
      if (outgoing !== event && (status === 400 || status === 422)) tracker.rejected = ledger.receipt;
      if (!accepted) result = { status: status ? `provider returned HTTP ${status}` : 'provider response unavailable' };
      const applied = tracker.applied;
      const sameApply = ledger && applied?.owner === ledger.owner && applied.receipt === ledger.receipt;
      tracker.current = { owner: ledger?.owner, accepted, targets: accepted ? targets : undefined,
        transient: !status || status === 429 || status >= 500,
        verification: matched ? 'recent main exchange' : undefined,
        usage: { model: request.body?.model }, baseline: ledger?.baseline ?? (sameApply ? applied.usage : null),
        status: result.status, delivery: ledger && deliveryFor(ledger, result) };
    }
  }
}

// Only this module handles Claude Code capabilities. The other modules compute
// the next state and any text to send from ordinary request and session data.
async function appendNotice($, text) {
  try {
    const response = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } });
    return !response.deny;
  } catch {
    return false;
  }
}

async function reportDelivery($, request) {
  if (!request.delivery || await $.session.id() !== request.owner) return;
  const { value, version } = await $.state.get(noticeKey);
  const notice = deliveryNotice(request, value);
  if (!notice) return;
  const claim = await $.state.set(noticeKey, notice.record, { ifVersion: version, lasts: 'transcript' });
  if (!claim.isSet || !notice.text) return;
  if (!await appendNotice($, notice.text)) {
    await $.state.set(noticeKey, { ...notice.record, pending: true }, { ifVersion: claim.version, lasts: 'transcript' });
  }
  return true;
}

async function checkThreshold($, request, options) {
  if (!request.usage?.inputTokens || !Number.isSafeInteger(options.threshold) || options.threshold <= 0) return;
  if (await $.session.id() !== request.owner) return;
  const { value, version } = await $.state.get(thresholdKey);
  const update = thresholdUpdate(request, value, options);
  if (!update) return;
  const claim = await $.state.set(thresholdKey, update.record, { ifVersion: version, lasts: 'transcript' });
  // Roll back only our own claim if the host refused the reminder.
  if (claim.isSet && update.text && !await appendNotice($, update.text)) {
    await $.state.set(thresholdKey, update.rollback, { ifVersion: claim.version, lasts: 'transcript' });
  }
}

export function register(on, options = {}) {
  const threshold = options.threshold_tokens ?? 500000;
  const budget = options.history_tokens;
  const target = Number.isSafeInteger(budget) && budget >= 5000 && budget <= 20000 ? budget : defaultHistoryTokens;
  const tracker = { sequence: 0, current: null, target, steps: new Set() };
  on('session.start', async ($, e, next) => {
    await $.tool.register({ name: 'context_outline', isDeferred: false, isReadOnly: true, isConcurrencySafe: true,
      description: 'Check measured input, history budget, active checkpoints, delivery and original row IDs. Use limit:1 for a small status check. Use search to find literal text in recoverable originals. candidates[].fold lists individual verified results.', inputSchema: outlineInput });
    await $.tool.register({ name: 'context_read', isDeferred: false, isReadOnly: true, isConcurrencySafe: true,
      description: 'Read a checkpoint note, row, block or completed call in 4000-character pages. Set source to original with a search hit or original ID to recover detail.', inputSchema: readInput });
    await $.tool.register({ name: 'edit_context', isDeferred: false,
      description: 'For long tasks preview one cumulative checkpoint with dryRun:true, operations:[{"checkpoint":"summary"}]. It replaces earlier edits and retires whole completed steps, including old thinking. Keep decisions, constraints, paths, checks and open work. Check the preview, then apply its plan separately. For small changes use fold with candidates[].fold or foldRange. Restore by active ID or restore:"all".', inputSchema: editInput });
    return next(e);
  });
  on('tool.offer', { tool: ['mcp__self-edit-context__context_outline', 'mcp__self-edit-context__context_read', 'mcp__self-edit-context__edit_context'] }, ($, e, next) => {
    if (e.agentId !== undefined || next.origin.agentId !== undefined) return { isOffered: false };
    return next(e);
  });
  on('tool.run', { tool: ['mcp__self-edit-context__context_outline', 'mcp__self-edit-context__context_read', 'mcp__self-edit-context__edit_context'] }, ($, e, next) => {
    if (e.agentId !== undefined || next.origin.agentId !== undefined) return { deny: 'Context tools are for the main conversation only.' };
    // These registered tools have no implementation in core. Supply their
    // results only for allowed calls from the main model, after permission.
    if (next.origin.plugin === 'engine' && toolNames.includes(e.tool)) return toolResult($, e, tracker);
    return next(e);
  });
  on('http.fetch', ($, e, next) => send($, e, next, tracker));
  on('turn.step', async function* ($, e, next) {
    const before = tracker.current;
    const main = e.agentId === undefined && next.origin.agentId === undefined && next.origin.plugin === 'engine';
    const step = { main, model: e.model };
    tracker.steps.add(step);
    let result;
    try {
      if (main) step.owner = await $.session.id().catch(() => undefined);
      result = yield* next(e);
    } finally {
      tracker.steps.delete(step);
    }
    if (!main) return result;
    try {
      if (tracker.current === before) {
        // No eligible request on this main step: don't display a previous
        // request's folds as if they had reached the current model.
        const { ledger } = await loadLedger($);
        tracker.current = { owner: ledger.owner, status: unseen, delivery: deliveryFor(ledger, { status: unseen }) };
      } else if (tracker.current?.accepted) {
        const current = tracker.current;
        const tokens = stepInput(result);
        if (tokens) {
          current.usage.inputTokens = tokens;
          current.usage.model ??= result.usage.model ?? null;
        } else current.unmeasured = true;
      }
      const current = tracker.current;
      const reported = await reportDelivery($, current);
      if (current.accepted) {
        const handled = reported || result.toolUses?.some(call => toolNames.includes(call.name));
        const attempted = result.toolUses?.some(call => call.name === toolNames[2]
          && (call.input?.apply || call.input?.operations?.some?.(op => op?.checkpoint !== undefined)));
        await checkThreshold($, current, { threshold, target, handled, attempted, reported, stopReason: result.stopReason });
      }
    } catch {
      // Optional self-editing must never interrupt the user's model response.
    }
    return result;
  });
}
