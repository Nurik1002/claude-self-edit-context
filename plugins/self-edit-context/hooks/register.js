import { compilePlan, project } from './edits.js';
import { outline, readPage } from './inspect.js';
import { editInput, outlineInput, readInput } from './schema.js';
import { checkThreshold } from './threshold.js';
import { indexMessages } from './transcript.js';
import { hasReceipt, mainRequest, projectRequest, withBody } from './transport.js';

const ledgerKey = { plugin: 'self-edit-context', key: 'ledger' };
// Transport diagnostics only. Never retain request bodies, headers, or originals.
let observed = { owner: null, status: 'no supported main request seen' };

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

function activeView(view, ledger) {
  if (!ledger.edits.length) return { edits: [] };
  if (!hasReceipt(view, ledger.receipt, ledger.lastPlan)) return { edits: [], warning: 'Apply receipt absent from current history.' };
  try {
    project(view, ledger.edits);
    return { edits: ledger.edits };
  } catch (error) {
    return { edits: [], warning: error.message };
  }
}

async function inspectTool($, event, read) {
  const { ledger } = await loadLedger($);
  const view = indexMessages(await $.session.messages({ as: 'api' }));
  const active = activeView(view, ledger);
  if (read) {
    if (!['working', 'original'].includes(event.source ?? 'working')) throw new Error('Unknown read source.');
    return readPage(view, event.source === 'original' ? [] : active.edits, event.id, event.offset);
  }
  return {
    transport: observed.owner === ledger.owner ? observed.status : 'no supported main request seen',
    warning: active.warning, active: ledger.edits.map(edit => edit.id), pending: ledger.pending?.id ?? null,
    ...outline(view, active.edits, event.start, event.limit),
  };
}

async function editTool($, event) {
  const { ledger, version } = await loadLedger($);
  const callId = event.tool_use_id;
  if (typeof callId !== 'string' || !callId) throw new Error('Missing engine tool call ID.');
  const view = indexMessages(await $.session.messages({ as: 'api' }));
  if (event.apply !== undefined) {
    if (event.operations !== undefined || event.dryRun !== undefined) throw new Error('Apply takes only the plan ID.');
    if (typeof event.apply !== 'string') throw new Error('Expected a plan ID.');
    const retry = ledger.lastPlan === event.apply;
    if (retry && (!ledger.edits.length || hasReceipt(view, ledger.receipt, event.apply))) {
      return { status: 'already accepted', plan: event.apply };
    }
    if (!retry && ledger.pending?.id !== event.apply) throw new Error('Unknown or superseded plan. Preview again.');
    const edits = retry ? ledger.edits : ledger.pending.edits;
    if (edits.length && observed.owner !== ledger.owner) throw new Error('No supported main Messages API request was seen.');
    project(view, edits);
    // An interrupted call may have saved state before its result entered the chat.
    // A retry can supply the missing receipt without applying an edit twice.
    await saveLedger($, version, { ...ledger, edits, receipt: callId, lastPlan: event.apply, pending: retry ? ledger.pending : null });
    return { status: retry ? 'already accepted' : 'accepted for the next matching request', active: edits.map(edit => edit.id) };
  }
  if (event.dryRun !== true) throw new Error('Preview with dryRun:true and operations, then apply the returned plan ID.');
  const active = activeView(view, ledger);
  if (active.warning && !event.operations?.some(op => op.restore === 'all')) {
    throw new Error(`${active.warning} Preview restore:all to discard stale edits first.`);
  }
  const edits = compilePlan(view, ledger.edits, event.operations);
  const before = project(view, active.edits);
  const after = project(view, edits);
  const savedChars = JSON.stringify(before).length - JSON.stringify(after).length;
  const id = `plan:${callId}`;
  await saveLedger($, version, { ...ledger, pending: { id, edits } });
  return { plan: id, activeAfter: edits.map(edit => edit.id), savedChars, estimatedTokensSaved: Math.round(savedChars / 4),
    cache: 'Editing an older message can invalidate the cached prefix from that point.' };
}

async function toolResult($, event, action) {
  if (event.agentId !== undefined) return { deny: 'Context tools are for the main conversation only.' };
  try {
    const result = action === 'edit' ? await editTool($, event) : await inspectTool($, event, action === 'read');
    return { result: JSON.stringify(result) };
  } catch (error) {
    return { result: JSON.stringify({ error: error.message }) };
  }
}

async function send($, event, next) {
  const body = mainRequest(event, next.origin.plugin);
  if (!body) return next(event);
  let outgoing = event;
  let owner = null;
  try {
    const { ledger } = await loadLedger($);
    owner = ledger.owner;
    const result = projectRequest(body, ledger);
    observed = { owner, status: result.status };
    if (result.body !== undefined) outgoing = withBody(event, result.body);
  } catch (error) {
    observed = { owner, status: `original; ${error.message}` };
  }
  return next(outgoing);
}

export function register(on, options = {}) {
  const threshold = options.threshold_tokens ?? 500000;
  on('session.start', async ($, e, next) => {
    await $.tool.register({ name: 'context_outline', isDeferred: false, isReadOnly: true, isConcurrencySafe: true,
      description: 'List current context IDs, active edits and last delivery status. Page with start/limit before editing.', inputSchema: outlineInput });
    await $.tool.register({ name: 'context_read', isDeferred: false, isReadOnly: true, isConcurrencySafe: true,
      description: 'Read a row, block or completed call result in 4000-character pages. Set source to original to recover folded detail.', inputSchema: readInput });
    await $.tool.register({ name: 'edit_context', isDeferred: false,
      description: 'Shorten finished work when it will help the task. Keep decisions, paths, checks and open work in the note. Preview fold, foldRange, text replacement or restore with dryRun:true. Apply the returned plan ID separately. Restore an active edit by ID or use restore:"all".', inputSchema: editInput });
    return next(e);
  });
  on('tool.offer', { tool: /^mcp__self-edit-context__(context_outline|context_read|edit_context)$/ },
    ($, e, next) => e.agentId === undefined ? next(e) : { isOffered: false });
  on('tool.run', { tool: 'mcp__self-edit-context__context_outline' }, ($, e) => toolResult($, e, 'outline'));
  on('tool.run', { tool: 'mcp__self-edit-context__context_read' }, ($, e) => toolResult($, e, 'read'));
  on('tool.run', { tool: 'mcp__self-edit-context__edit_context' }, ($, e) => toolResult($, e, 'edit'));
  on('http.fetch', ($, e, next) => send($, e, next));
  on('turn.step', async function* ($, e, next) {
    const before = observed;
    const result = yield* next(e);
    if (e.agentId === undefined && observed !== before && observed.owner !== null) {
      try {
        await checkThreshold($, result.usage, threshold, observed.owner);
      } catch {
        // Optional self-editing must never interrupt the user's model response.
      }
    }
    return result;
  });
}
