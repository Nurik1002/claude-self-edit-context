import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, logs, mainBody, prefix } from './support.mjs';

const settings = { threshold_tokens: 30000 };
const preview = { dryRun: true, operations: [{ checkpoint: 'The build passed. Review the result.' }] };
const attempt = { name: `${prefix}edit_context`, input: preview };
const serverToolUses = [{ id: 'advice', name: 'advisor', input: {}, startedAt: 1, endedAt: 2 }];
const thread = { type: 'continue', previous_message_id: 'prior' };
const input = input_tokens => ({ input_tokens });
const alerts = f => f.reminders.filter(m => /self-edit threshold/.test(m.content[0].text));
const outline = f => f.tool('context_outline', { limit: 1 });

function continuation(f, withTools = false) {
  const model = 'claude';
  const body = withTools ? mainBody(f.messages, { thread, model })
    : JSON.stringify({ thread, model, messages: f.messages.slice(-1), stream: true });
  return { body };
}

async function session(options = settings, saved) {
  const f = fixture(options, saved);
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  return f;
}

async function accept(f, before) {
  await f.step(input(before - 100));
  const result = await f.tool('edit_context', preview, 'preview');
  assert.ok(result.plan, JSON.stringify(result));
  f.record('preview', preview, JSON.stringify(result));
  await f.step(input(before), { toolUses: [{ name: attempt.name, input: { apply: result.plan } }] });
  assert.ok((await f.tool('edit_context', { apply: result.plan }, 'commit')).active);
  f.receipt('commit', result.plan);
}

test('only the last executor input counts in a server loop, including each cache counter once', async () => {
  const f = await session();
  const loop = { ...input(26000), cache_read_input_tokens: 20000, cache_creation_input_tokens: 6000,
    iterations: [{ type: 'message', ...input(26000) }, { type: 'advisor_message', ...input(80000) },
      { type: 'message', ...input(0), cache_read_input_tokens: 20000, cache_creation_input_tokens: 6000, output_tokens: 7000 }] };
  await f.step(loop, { serverToolUses });
  assert.equal((await outline(f)).history.inputTokens, 26000);
  assert.equal(f.reminders.length, 0);
  loop.iterations.at(-1).input_tokens = 4000;
  loop.input_tokens += 4000;
  await f.step(loop, { serverToolUses });
  assert.equal(alerts(f).length, 1);
  assert.match(f.reminders[0].content[0].text, /30000 input tokens/);
});

test('a server total without a reliable final pass never becomes an alert or a measured saving', async () => {
  const f = await session();
  f.setContext({ tokens: 70000 });
  for (const usage of [input(71000), { ...input(72000), iterations: [{ type: 'advisor_message', ...input(1000) }] },
    { ...input(73000), iterations: [{ type: 'message', input_tokens: -1 }] }]) {
    await f.step(usage, { serverToolUses });
    const { history } = await outline(f);
    assert.equal(history.inputTokens, undefined);
    assert.match(history.source, /unavailable/i);
  }
  assert.equal(f.reminders.length, 0);
  await accept(f, 34000);
  await f.step(input(62000), { serverToolUses });
  assert.equal((await outline(f)).delivery.measurement, undefined);
  await f.step(input(15000));
  assert.equal((await outline(f)).delivery.measurement, undefined);
});

test('thread continuations leave the body alone and cannot reuse a full request as proof', async () => {
  const f = await session();
  await accept(f, 37000);
  await f.step(input(18000));
  const first = await outline(f);
  for (const fullShape of [false, true]) {
    const { sent, original } = await f.step(input(36000), continuation(f, fullShape));
    assert.equal(sent, original);
    const state = await outline(f);
    assert.match(state.transport, /continuation/i);
    assert.equal(state.delivery, undefined);
    assert.deepEqual(state.candidates, []);
    assert.equal((await f.tool('edit_context', preview, 'defer')).deferred, true);
    assert.equal((await f.tool('edit_context', { apply: 'plan:preview' }, 'defer-apply')).deferred, true);
  }
  assert.equal(f.reminders.length, 2, 'no false failure, success or reminder on partial history');
  const { sent, original } = await f.step(input(39000));
  assert.notEqual(sent, original);
  assert.deepEqual((await outline(f)).delivery, first.delivery);
  assert.equal(alerts(f).length, 2, 'the next full request can start a new cycle');
  assert.equal(f.reminders.length, 3);
});

test('an unfinished preview can recover on a full request after growth, exactly once across resume', async () => {
  for (const partial of [true, false]) {
    const f = await session();
    await f.step(input(31000));
    await f.step(input(31100), { toolUses: [{ name: `${prefix}context_outline`, input: {} }] });
    await f.step(input(32000), { toolUses: [attempt], ...(partial && continuation(f)) });
    const plan = await f.tool('edit_context', preview, 'unfinished');
    assert.ok(partial ? plan.deferred : plan.plan);
    await f.step(input(37999), { stopReason: 'end_turn' });
    await f.step(input(39500), continuation(f));
    assert.equal(f.reminders.length, 1);
    const resumed = f.resume();
    await resumed.start();
    await resumed.step(input(40000));
    assert.equal(alerts(resumed).length, 1);
    await resumed.step(input(41000), { toolUses: [attempt] });
    await resumed.step(input(50000), { stopReason: 'end_turn' });
    assert.equal(resumed.reminders.length, 1);
  }
});

test('a model switch uses growth on the new model, never a comparison across deployments', async () => {
  const f = await session();
  await accept(f, 38000);
  await f.step(input(27000));
  const model = 'other-model';
  const route = { model, body: mainBody(f.messages, { model }) };
  await f.step(input(29000), route);
  await f.step(input(34999), route);
  assert.equal(f.reminders.length, 2);
  const resumed = f.resume();
  await resumed.start();
  await resumed.step(input(35000), route);
  assert.equal(alerts(resumed).length, 1);
  await resumed.step(input(60000), route);
  await resumed.step(input(78000));
  assert.equal(resumed.reminders.length, 1, 'switching back cannot repeat recovery');
});

test('switching before the first delivery still permits recovery without claiming a saving', async () => {
  const f = await session();
  await accept(f, 42000);
  const model = 'other-model';
  const route = { model, body: mainBody(f.messages, { model }) };
  await f.step(input(32000), route);
  assert.equal((await outline(f)).delivery.measurement, undefined);
  const resumed = f.resume();
  await resumed.start();
  await resumed.step(input(37999), route);
  assert.equal(resumed.reminders.length, 0);
  await resumed.step(input(38000), route);
  assert.equal(alerts(resumed).length, 1);
  await resumed.step(input(62000), route);
  assert.equal(resumed.reminders.length, 1);
  assert.equal((await outline(resumed)).delivery.measurement, undefined);
});

test('an older stuck latch gets a single recovery after growth and retries a refused append', async () => {
  const saved = { threshold: { owner: 'main-session', threshold: 30000, strategy: 'checkpoint' } };
  const f = await session(settings, saved);
  let attempts = 0;
  f.setAppend(async message => {
    if (!attempts++) return { deny: 'busy' };
    f.reminders.push(message);
    return { uuid: 'note' };
  });
  await f.step(input(35999));
  assert.equal(attempts, 0);
  await f.step(input(36000));
  await f.step(input(37000));
  await f.step(input(54000), { stopReason: 'end_turn' });
  assert.equal(attempts, 2);
  assert.equal(alerts(f).length, 1);
});

test('an interrupted request never replaces the first measurement or repeatedly announces it', async () => {
  const f = await session({ threshold_tokens: 0 });
  await accept(f, 41000);
  await f.step(input(27000));
  const first = (await outline(f)).delivery.measurement;
  assert.equal(first.netInputTokensSaved, 14000);
  for (const status of [429, 503]) {
    await f.step(null, { status, stopReason: null });
    assert.equal((await outline(f)).delivery.status, 'not sent');
    await f.step(input(54000));
    assert.deepEqual((await outline(f)).delivery.measurement, first);
  }
  assert.equal(f.reminders.length, 1);
  const changed = structuredClone(f.messages);
  changed[2].content[0].content = 'Other result.';
  await f.step(input(56000), { body: mainBody(changed) });
  assert.equal((await outline(f)).delivery.status, 'not sent');
  assert.equal(f.reminders.length, 2, 'a genuine mismatch warns');
  const resumed = f.resume();
  await resumed.start();
  await resumed.step(input(57000));
  assert.deepEqual((await outline(resumed)).delivery.measurement, first);
  assert.equal(resumed.reminders.length, 0);
});

test('a declined delivery notification retries with the original input on resume', async () => {
  const f = await session({ threshold_tokens: 0 });
  await accept(f, 41000);
  f.setAppend(async () => ({ deny: 'busy' }));
  await f.step(input(25000));
  const resumed = f.resume();
  await resumed.start();
  await resumed.step(input(51000));
  await resumed.step(input(53000));
  assert.equal(resumed.reminders.length, 1);
  assert.match(resumed.reminders[0].content[0].text, /41000 → 25000/);
  assert.equal((await outline(resumed)).delivery.measurement.netInputTokensSaved, 16000);
});
