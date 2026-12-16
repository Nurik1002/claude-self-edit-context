import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, logs, mainBody, prefix } from './support.mjs';

const summary = 'Build succeeded. Next: review the release notes.';
const adaptive = { model: 'claude-sonnet-5-5', thinking: { type: 'adaptive', display: 'updates' } };
const bindingBeta = 'thinking-binding-controls-2026-08-01';

async function preview(f, id = 'summary', note = summary) {
  const op = { dryRun: true, operations: [{ checkpoint: note }] };
  const result = await f.tool('edit_context', op, id);
  assert.ok(result.plan, JSON.stringify(result));
  f.record(id, op, JSON.stringify(result));
  return result;
}

async function apply(f, plan, id = 'commit') {
  const result = await f.tool('edit_context', { apply: plan }, id);
  assert.ok(result.active, JSON.stringify(result));
  f.receipt(id, plan);
}

test('Foundry accepts system placement after a retired result shared its row with user text', async () => {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  const followUp = { type: 'text', text: 'Retain this correction.' };
  f.messages[2].content.push(followUp);
  const system = { role: 'system', content: [{ type: 'text', text: 'Keep repository rules.' }] };
  function route() {
    const messages = structuredClone(f.messages);
    messages.splice(1, 0, system);
    return { body: mainBody(messages, adaptive), url: 'https://example.services.ai.azure.com/anthropic/v1/messages' };
  }
  await f.send(route());
  const result = await preview(f);
  await f.send(route());
  await apply(f, result.plan);
  const { sent } = await f.send(route());
  const messages = JSON.parse(sent.init.body).messages;
  assert.deepEqual(messages[1], system);
  assert.equal(messages[2].role, 'assistant');
  assert.deepEqual(messages[3].content, [followUp]);
  assert.equal(sent.init.body.includes('t-build'), false);
});

test('signed replies after a changed prefix are kept intact on delivery and restore', async () => {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  const signed = { type: 'thinking', thinking: 'opaque', signature: 'sig' };
  f.messages[3].content = [signed, { type: 'text', text: 'Build complete.' }];
  const headers = { 'Anthropic-Beta': 'other-feature', 'Content-Length': '123' };
  const send = (body = adaptive) => f.send({ body: mainBody(f.messages, body), headers });
  const initial = await send();
  assert.equal(initial.sent, initial.original);
  const result = await preview(f);
  await send();
  await apply(f, result.plan);
  const sent = (await send()).sent;
  assert.equal(sent.init.headers['Anthropic-Beta'], `other-feature,${bindingBeta}`);
  assert.deepEqual(JSON.parse(sent.init.body).thinking, { ...adaptive.thinking, block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  assert.deepEqual(JSON.parse(sent.init.body).messages[1].content[0], signed);
  assert.deepEqual(JSON.parse((await send({ thinking: { type: 'disabled' } })).sent.init.body).thinking, { type: 'disabled' });
  const policy = { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'error' } };
  assert.deepEqual(JSON.parse((await send({ thinking: policy })).sent.init.body).thinking, policy);
  const undo = await f.tool('edit_context', { operations: [{ restore: 'all' }], dryRun: true }, 'undo');
  await apply(f, undo.plan, 'undo-apply');
  const restored = (await send()).sent;
  assert.deepEqual(JSON.parse(restored.init.body).messages, f.messages);
  assert.equal(restored.init.headers['Anthropic-Beta'], `other-feature,${bindingBeta}`);
});

test('an ignored reminder gets one follow-up at a turn boundary or after substantial growth', async () => {
  for (const boundary of [{ input: 505000, stopReason: 'end_turn' }, { input: 600000, stopReason: 'tool_use' }]) {
    const f = fixture();
    await f.start();
    await f.step({ input_tokens: 500000 });
    await f.step({ input_tokens: 504000 }, { toolUses: [{ name: 'Read', input: {} }] });
    assert.equal(f.reminders.length, 1);
    await f.step({ input_tokens: boundary.input }, boundary);
    assert.equal(f.reminders.length, 2);
    await f.step({ input_tokens: 780000 }, { stopReason: 'end_turn' });
    assert.equal(f.reminders.length, 2);
  }
});

test('inspecting a checkpoint cancels the follow-up even across a small dip in input', async () => {
  const f = fixture();
  await f.start();
  await f.step({ input_tokens: 501000 });
  await f.step({ input_tokens: 499000 }, { toolUses: [{ name: `${prefix}context_outline`, input: { limit: 1 } }] });
  await f.step({ input_tokens: 620000 }, { stopReason: 'end_turn' });
  assert.equal(f.reminders.length, 1);
});

async function partialCheckpoint(before, after) {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  await f.step({ input_tokens: before - 1000 });
  const { plan } = await preview(f);
  await f.step({ input_tokens: 1000, cache_read_input_tokens: before - 1000 }, {
    toolUses: [{ name: `${prefix}edit_context`, input: { apply: plan } }],
  });
  await apply(f, plan);
  await f.step({ input_tokens: 100, cache_creation_input_tokens: after - 100 });
  assert.equal(f.reminders.length, 2, 'the crossing and the accepted edit');
  assert.match(f.reminders[1].content[0].text, new RegExp(`${before} → ${after}`));
  return f;
}

test('a large confirmed cut into the 80–100% band permits one new crossing, including after resume', async () => {
  const f = await partialCheckpoint(630000, 430000);
  await f.step({ input_tokens: 499999 }, { stopReason: 'end_turn' });
  assert.equal(f.reminders.length, 2);
  const resumed = f.resume();
  await resumed.start();
  await resumed.step({ input_tokens: 500000 });
  assert.equal(resumed.reminders.length, 1);
  assert.match(resumed.reminders[0].content[0].text, /reached the self-edit threshold/);
  await resumed.step({ input_tokens: 510000 }, { toolUses: [{ name: `${prefix}context_outline` }] });
  const later = resumed.resume();
  await later.start();
  await later.step({ input_tokens: 490000 });
  await later.step({ input_tokens: 750000 }, { stopReason: 'end_turn' });
  assert.equal(later.reminders.length, 0, 'the same delivery cannot keep opening new cycles');
});

test('an already high resumed chat retries a refused crossing and allows only one unanswered follow-up', async () => {
  const resumed = (await partialCheckpoint(610000, 440000)).resume();
  await resumed.start();
  let attempts = 0;
  resumed.setAppend(async message => {
    if (!attempts++) return { deny: 'busy' };
    resumed.reminders.push(message);
    return { uuid: 'queued' };
  });
  await resumed.step({ input_tokens: 690000 });
  await resumed.step({ input_tokens: 700000 });
  await resumed.step({ input_tokens: 710000 }, { stopReason: 'end_turn' });
  await resumed.step({ input_tokens: 810000 }, { stopReason: 'end_turn' });
  assert.equal(attempts, 3);
  assert.match(resumed.reminders[0].content[0].text, /700000 input tokens/);
  assert.match(resumed.reminders[1].content[0].text, /deferred the checkpoint/);
});

test('a streamed apply keeps its measured model across a restart', async () => {
  const f = fixture({ threshold_tokens: 30000 });
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  await f.step({ input_tokens: 39000 });
  const { plan } = await preview(f);
  await f.step({ input_tokens: 41000 }, {
    toolUses: [{ name: `${prefix}edit_context`, input: { apply: plan } }],
    duringStream: () => apply(f, plan),
  });
  await f.step({ input_tokens: 26000 });
  const resumed = f.resume();
  await resumed.start();
  await resumed.step({ input_tokens: 35000 }, { body: mainBody(resumed.messages, adaptive) });
  assert.equal(resumed.reminders.length, 0);
  await resumed.step({ input_tokens: 31000 });
  assert.equal(resumed.reminders.length, 1);
});

test('a small cut or one still over budget needs real growth before a new reminder', async () => {
  for (const [before, after] of [[501000, 499000], [640000, 510000]]) {
    const f = await partialCheckpoint(before, after);
    await f.step({ input_tokens: after + 2000 }, { stopReason: 'end_turn' });
    await f.step({ input_tokens: after + 99999 }, { stopReason: 'end_turn' });
    assert.equal(f.reminders.length, 2);
    await f.step({ input_tokens: after + 100000 });
    assert.equal(f.reminders.length, 3);
    assert.match(f.reminders[2].content[0].text, /reached the self-edit threshold/);
  }
});

test('a non-saving edit or a different deployment cannot re-arm a closed cycle', async () => {
  const increased = await partialCheckpoint(520000, 522000);
  await increased.step({ input_tokens: 750000 }, { stopReason: 'end_turn' });
  assert.equal(increased.reminders.length, 2);
  const switched = await partialCheckpoint(650000, 450000);
  await switched.step({ input_tokens: 700000 }, { body: mainBody(switched.messages, adaptive) });
  assert.equal(switched.reminders.length, 2);
});

test('a deliberate restore across the threshold does not immediately ask to summarize again', async () => {
  const f = fixture({ threshold_tokens: 30000 });
  await f.start();
  f.messages[2].content[0].content = logs.repeat(5);
  await f.step({ input_tokens: 42857 });
  const result = await preview(f);
  await apply(f, result.plan);
  await f.step({ input_tokens: 21413 });
  const undo = await f.tool('edit_context', { operations: [{ restore: 'all' }], dryRun: true }, 'undo');
  await f.step({ input_tokens: 28693 });
  await apply(f, undo.plan, 'undo-apply');
  await f.step({ input_tokens: 50297 });
  await f.step({ input_tokens: 55000 }, { stopReason: 'end_turn' });
  assert.equal(f.reminders.length, 3, 'one initial nudge, one delivery notice and one restore notice');
  assert.match(f.reminders.at(-1).content[0].text, /original messages/);
  await f.step({ input_tokens: 23000 });
  await f.step({ input_tokens: 30000 });
  assert.equal(f.reminders.length, 4, 'a later real crossing still asks for a checkpoint');
});

function readStep(id, content) {
  return [
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'private reasoning', signature: `signature-${id}` },
      { type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.md` } },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
  ];
}

test('one checkpoint covers hundreds of steps in a single turn and can recover an exact archived line', async () => {
  const f = fixture({ history_tokens: 5000 });
  await f.start();
  f.messages.splice(1);
  for (let n = 0; n < 240; n++) f.messages.push(...readStep(`read-${n}`, `Result ${n}\n${logs.slice(0, 1300)}`));
  const needle = 'evidence [A+B] * 🪐';
  const source = '☕🧪'.repeat(3000) + needle;
  f.messages[2].content[0].content = source;
  f.messages[3].content[0] = { type: 'redacted_thinking', data: 'protected' };
  const before = structuredClone(f.messages);
  await f.step({ input_tokens: 90000 });
  const { checkpoint, plan, activeAfter } = await preview(f);
  assert.deepEqual(activeAfter, [checkpoint.id]);
  assert.ok(checkpoint.steps > 200 && checkpoint.steps < 240);
  assert.equal(checkpoint.thinkingBlocks, checkpoint.steps);
  assert.equal(checkpoint.toolPairs, checkpoint.steps);
  assert.ok(checkpoint.estimatedHistoryTokens <= 5000);
  await f.step({ input_tokens: 2100, cache_read_input_tokens: 85000, cache_creation_input_tokens: 3500 });
  await apply(f, plan);
  const later = readStep('later', 'New evidence must not slide into the existing checkpoint.');
  f.messages.push(...later);
  const { sent } = await f.step({ input_tokens: 100, cache_creation_input_tokens: 12000, cache_read_input_tokens: 3000 });
  const compressed = JSON.parse(sent.init.body).messages;
  assert.deepEqual(compressed, [before[0], ...f.messages.slice(1 + checkpoint.steps * 2)]);
  assert.deepEqual(before, f.messages.slice(0, before.length));
  assert.equal(sent.init.body.includes(needle), false);
  assert.equal(sent.init.body.split(summary).length, 2, 'the summary lives in the original assistant call exactly once');
  const status = await f.tool('context_outline', { start: 1, limit: 2 });
  assert.deepEqual(status.delivery.measurement, { beforeInputTokens: 90600, afterInputTokens: 15100, netInputTokensSaved: 75500 });
  assert.equal(status.rows[1].blocks[0].foldedUnder, checkpoint.id);
  assert.ok(status.candidates.every(c => c.row > checkpoint.steps * 2));
  assert.equal((await f.tool('context_read', { id: checkpoint.id })).text, summary);
  const search = await f.tool('context_outline', { search: needle });
  const [hit] = search.matches;
  assert.equal(search.matches.length, 1);
  assert.equal(hit.offset, 5940);
  const page = await f.tool('context_read', { id: hit.id, offset: hit.offset, source: 'original' });
  assert.equal(page.text, '☕🧪'.repeat(30) + needle);
  assert.equal((await f.tool('context_read', { id: 'call:read-0' })).text.includes(needle), false);
  assert.deepEqual((await f.tool('context_outline', { search: 'private reasoning' })).matches, []);
  assert.equal((await f.tool('context_read', { id: status.rows[0].blocks[0].id, source: 'original' })).text.includes('private reasoning'), false);
  await f.step({ input_tokens: 29000 });
  const next = await f.tool('context_outline', { limit: 1 });
  assert.equal(next.history.inputTokens, 29000);
  assert.deepEqual(next.delivery.measurement, status.delivery.measurement, 'the first confirmed input stays fixed');
  const undo = await f.tool('edit_context', { dryRun: true, operations: [{ restore: checkpoint.id }] }, 'undo');
  await apply(f, undo.plan, 'restore');
  assert.deepEqual(JSON.parse((await f.send()).sent.init.body).messages, f.messages);
});

test('a protected sibling keeps the whole exchange; changed inputs, images and inline reminders stay untouched', async () => {
  const f = fixture();
  await f.start();
  f.messages.splice(1);
  const parallel = readStep('image', [{ type: 'image', source: { type: 'base64', data: 'opaque' } }]);
  parallel[0].content.push({ type: 'tool_use', id: 'also', name: 'Read', input: {} });
  parallel[1].content.push({ type: 'tool_result', tool_use_id: 'also', content: logs });
  f.messages.push(...parallel, ...readStep('changed', logs), ...readStep('inline', `${logs}<system-reminder>Keep.</system-reminder>`),
    ...readStep('verified', logs.repeat(3)), ...readStep('current', logs));
  const route = () => {
    const messages = structuredClone(f.messages);
    messages[3].content[1].input.file_path = 'other.md';
    return { body: mainBody(messages) };
  };
  await f.send(route());
  const result = await preview(f);
  assert.equal(result.checkpoint.steps, 1);
  await f.send(route());
  await apply(f, result.plan);
  const { sent, original } = await f.send(route());
  const expected = JSON.parse(original.init.body).messages;
  expected.splice(7, 2);
  assert.deepEqual(JSON.parse(sent.init.body).messages, expected);
});

test('changed or missing source, summary or receipt cancels the whole checkpoint', async () => {
  const f = fixture();
  await f.start();
  f.messages.splice(1, 0, ...readStep('first', logs.repeat(3)), ...readStep('second', logs.repeat(3)));
  await f.send();
  const result = await preview(f);
  assert.ok(result.checkpoint.steps >= 2);
  const altered = structuredClone(f.messages);
  altered[4].content[0].content = 'Different result';
  await f.send({ body: mainBody(altered) });
  assert.match((await f.tool('edit_context', { apply: result.plan }, 'stale')).error, /changed/);
  await f.send();
  await apply(f, result.plan);
  for (const change of [
    m => { m[3].content[0].signature = 'changed'; },
    m => { m[4].content[0].content = 'Different result'; },
    m => { m.at(-4).content[0].input.operations[0].checkpoint = 'Other note'; },
    m => { m.at(-3).content[0].is_error = true; },
    m => { m.splice(-2); },
  ]) {
    const messages = structuredClone(f.messages);
    change(messages);
    const { sent, original } = await f.send({ body: mainBody(messages) });
    assert.equal(sent, original);
    assert.equal((await f.tool('context_outline', { limit: 1 })).delivery.status, 'not sent');
  }
  assert.equal((await f.send()).sent.init.body.includes('signature-first'), false);
});

test('a rejected body is not sent again and cannot report savings or hide originals', async () => {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  await f.step({ input_tokens: 35000 });
  await apply(f, (await preview(f)).plan);
  const initial = await f.step(null, { status: 400 });
  assert.notEqual(initial.sent, initial.original);
  const retry = await f.step({ input_tokens: 34789 });
  assert.equal(retry.sent, retry.original);
  const { delivery } = await f.tool('context_outline', { limit: 1 });
  assert.equal(delivery.status, 'not sent');
  assert.equal(delivery.measurement, undefined);
  assert.equal((await f.tool('context_read', { id: 'call:t-build' })).text, logs.slice(0, 4000));
});

test('a new cumulative checkpoint supersedes the old cut, without comparing input across models', async () => {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  await f.step({ input_tokens: 34500 });
  await apply(f, (await preview(f)).plan);
  await f.step({ input_tokens: 15000 }, { body: mainBody(f.messages, adaptive) });
  const first = await f.tool('context_outline', { limit: 1 });
  assert.equal(first.delivery.status, 'sent');
  assert.equal(first.delivery.measurement, undefined);
  f.messages.push(...readStep('more', logs.repeat(4)), ...readStep('tail', 'In progress.'));
  await f.step({ input_tokens: 46000 });
  const note = 'Build succeeded. Release notes checked. Finish the user report.';
  const second = await preview(f, 'new-summary', note);
  assert.equal(second.checkpoint.supersedes, 1);
  await f.step({ input_tokens: 47500 });
  await apply(f, second.plan, 'second-apply');
  const { sent } = await f.step({ input_tokens: 13000 });
  assert.equal(sent.init.body.includes(summary), false);
  assert.equal(sent.init.body.split(note).length, 2);
  const final = await f.tool('context_outline', { limit: 1 });
  assert.deepEqual(final.active, [second.checkpoint.id]);
  assert.equal(final.delivery.measurement.netInputTokensSaved, 34500);
  const history = await f.tool('context_outline', { search: summary });
  assert.ok(history.matches.some(hit => hit.excerpt.includes(summary)));
});

test('an apply and a later inspection can run while their responses are still streaming', async () => {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(5);
  await f.step({ input_tokens: 41661 });
  const result = await preview(f);
  await f.step({ input_tokens: 43, cache_creation_input_tokens: 7000, cache_read_input_tokens: 40000 }, {
    toolUses: [{ name: `${prefix}edit_context`, input: { apply: result.plan } }],
    duringStream: () => apply(f, result.plan),
  });
  await f.step({ input_tokens: 19286 });
  const expected = { beforeInputTokens: 47043, afterInputTokens: 19286, netInputTokensSaved: 27757 };
  assert.deepEqual((await f.tool('context_outline', { limit: 1 })).delivery.measurement, expected);
  let status;
  await f.step({ input_tokens: 23633 }, { duringStream: async () => { status = await f.tool('context_outline', { limit: 1 }); } });
  assert.deepEqual(status.delivery.measurement, expected);
  assert.equal(f.reminders.length, 1);
});
