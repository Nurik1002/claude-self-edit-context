import assert from 'node:assert/strict';
import test from 'node:test';
import { endpoint, fixture, logs, mainBody, prefix } from './support.mjs';

const model = 'claude-opus-5-5';
const foundry = 'https://example-resource.services.ai.azure.com/anthropic/v1/messages';
const tools = [{ name: 'Read' }, { name: 'Bash' }];
const note = 'Build complete. Review the test report next.';
const preview = { dryRun: true, operations: [{ checkpoint: note }] };
const fold = { dryRun: true, operations: [{ fold: 'call:t-build', note }] };

function retry(messages, options = {}) {
  return { url: foundry, model, headers: { 'X-Claude-Code-Session-Id': '[redacted]' },
    body: mainBody(messages, { model, tools, ...options }) };
}

async function foldedChat() {
  const f = fixture();
  await f.start();
  await f.send();
  const { plan } = await f.tool('edit_context', fold, 'preview');
  await f.tool('edit_context', { apply: plan }, 'applied');
  f.receipt('applied', plan);
  return f;
}

test('after a reload, Foundry can checkpoint and restore with the original, shorter tool list', async () => {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  // No prior successful request in this plugin instance. No session header value or class hint.
  const initial = await f.step({ input_tokens: 501000 }, retry(f.messages));
  assert.equal(initial.sent, initial.original);
  assert.equal((await f.tool('context_outline', { limit: 1 })).transport, 'original');
  assert.equal(f.reminders.length, 1);
  const result = await f.tool('edit_context', preview, 'summary');
  assert.ok(result.plan, JSON.stringify(result));
  f.record('summary', preview, JSON.stringify(result));
  const wire = structuredClone(f.messages);
  const encoded = { dryRun: 'true', operations: JSON.stringify(preview.operations, null, 2) };
  wire.at(-2).content[0].input = encoded;
  await f.step({ input_tokens: 502000 }, retry(wire));
  const accepted = await f.tool('edit_context', { apply: result.plan }, 'commit');
  assert.deepEqual(accepted.active, result.activeAfter);
  f.receipt('commit', result.plan);
  wire.push(...f.messages.slice(-2));
  const { sent } = await f.step({ input_tokens: 25000 }, retry(wire));
  const body = JSON.parse(sent.init.body);
  assert.deepEqual(body.tools, tools);
  assert.equal(body.messages.some(m => m.content[0]?.id === 't-build'), false);
  assert.deepEqual(body.messages.at(-4).content[0].input, encoded);
  const outline = await f.tool('context_outline', { limit: 1 });
  assert.equal(outline.delivery.status, 'sent');
  assert.equal(outline.delivery.measurement.netInputTokensSaved, 477000);
  const undo = await f.tool('edit_context', { dryRun: true, operations: [{ restore: 'all' }] }, 'undo');
  await f.tool('edit_context', { apply: undo.plan }, 'restore');
  f.receipt('restore', undo.plan);
  wire.push(...f.messages.slice(-2));
  const restored = await f.step({ input_tokens: 504000 }, retry(wire));
  assert.equal(restored.original, restored.sent);
  assert.equal((await f.tool('context_outline', {})).delivery.status, 'restored');
});

test('a failed send followed by a partial declaration list uses fresh proof, not the previous request', async () => {
  const f = fixture();
  await f.start();
  await f.step({}, { status: 400 });
  const current = retry(f.messages, { tools: [...tools, { name: `${prefix}context_outline` }] });
  const headers = { 'X-Claude-Code-Request-Class': 'main', 'X-Claude-Code-Session-Id': 'main-session' };
  await f.step({ input_tokens: 15000 }, { ...current, url: endpoint, headers });
  const result = await f.tool('edit_context', fold, 'preview');
  assert.ok(result.plan, JSON.stringify(result));
  f.record('preview', fold, 'reviewed');
  const changed = structuredClone(f.messages);
  changed[2].content[0].content = 'New output';
  await f.step({ input_tokens: 15500 }, retry(changed));
  assert.match((await f.tool('edit_context', { apply: result.plan }, 'apply')).error, /outgoing request/);
});

test('follow-up text split across blocks after images must still match the local prompt', async () => {
  const f = fixture();
  await f.start();
  f.messages.at(-1).content = [{ type: 'text', text: 'Review the two charts.' }, { type: 'text', text: 'Explain both.' }];
  const wire = structuredClone(f.messages);
  wire.at(-1).content.unshift({ type: 'text', text: 'Attachments' }, { type: 'image' }, { type: 'image' });
  await f.step({ input_tokens: 6000 }, retry(wire));
  const verified = await f.tool('context_outline', { limit: 1 });
  assert.equal(verified.verification, 'recent main exchange');
  assert.deepEqual(verified.candidates.map(c => c.fold), ['call:t-build']);
  wire.at(-1).content.at(-2).text = 'A different question.';
  await f.step({}, retry(wire));
  assert.deepEqual((await f.tool('context_outline', { limit: 1 })).candidates, []);
});

test('a serialized checkpoint is checked against the exact note and a successful receipt', async () => {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(4);
  await f.send();
  const result = await f.tool('edit_context', preview, 'draft');
  f.record('draft', preview, JSON.stringify(result));
  await f.send();
  await f.tool('edit_context', { apply: result.plan }, 'commit');
  f.receipt('commit', result.plan);
  const wire = structuredClone(f.messages);
  const input = { dryRun: 'true', operations: JSON.stringify(preview.operations) };
  const send = async fields => {
    wire.at(-4).content[0].input = { ...input, ...fields };
    return f.send({ body: mainBody(wire) });
  };
  const valid = await send({});
  assert.notEqual(valid.sent, valid.original);
  for (const changed of [{ dryRun: 'false' }, { operations: 'invalid' }, { operations: JSON.stringify(input.operations) },
    { operations: JSON.stringify([{ checkpoint: `${note} changed` }]) }, { operations: JSON.stringify([...preview.operations, ...preview.operations]) }]) {
    const { sent, original } = await send(changed);
    assert.equal(sent, original);
  }
  wire.at(-1).content[0].is_error = true;
  const rejected = await send({});
  assert.equal(rejected.sent, rejected.original);
});

test('a copied history cannot authorize an agent, side request or detached send', async () => {
  const f = await foldedChat();
  const current = retry(f.messages);
  const detached = await f.send(current);
  assert.equal(detached.sent, detached.original);
  for (const extra of [
    { agentId: 'child' }, { httpAgent: 'child' }, { stepOrigin: 'another-mod' }, { origin: 'another-mod' },
    { model: 'other-model' }, { headers: { 'x-claude-code-session-id': 'other-session' } },
    { headers: { 'x-claude-code-agent-id': '[redacted]' } }, { headers: { 'X-Claude-Code-Parent-Agent-Id': 'a' } },
    { headers: { 'X-Claude-Code-Agent-Type': 'fork' } }, { headers: { 'x-claude-code-request-class': 'auxiliary' } },
    { headers: { 'X-Claude-Code-Compaction': 'auto' } }, { headers: { Digest: 'signed' } },
    { url: 'https://example.invalid/v1/messages' }, retry(f.messages, { stream: false }),
  ]) {
    const { sent, original } = await f.step({ input_tokens: 520000 }, { ...current, ...extra });
    assert.equal(sent, original);
  }
  const main = await f.step({ input_tokens: 6000 }, { ...current, duringStream: async () => {
    for (const options of [{ ...current, agentId: 'child' }, { agentId: 'child' }]) {
      const agent = await f.step({ input_tokens: 900000 }, options);
      assert.equal(agent.sent, agent.original);
    }
  } });
  assert.match(main.sent.init.body, /folded call:t-build/);
  const outline = await f.tool('context_outline', {});
  assert.equal(outline.history.inputTokens, 6000);
  assert.equal(outline.delivery.status, 'sent');
  assert.ok(f.reminders.every(note => !note.content[0].text.includes('threshold')));
});

test('a missing, ambiguous, stale or unreadable local exchange gives no targets on a retry', async () => {
  const f = await foldedChat();
  const current = retry(f.messages);
  const other = structuredClone(f.messages);
  other.at(-2).content[0].name = 'Read';
  for (const rows of [null, [], f.messages.slice(0, -2), [...f.messages, ...f.messages.slice(-2)], other]) {
    f.recent(rows);
    const { sent, original } = await f.step({ input_tokens: 555000 }, current);
    assert.equal(sent, original);
    assert.equal((await f.tool('context_outline', {})).delivery.status, 'not sent');
  }
  f.recent(f.messages);
  const differentTail = [...f.messages, { role: 'user', content: 'Summarize for an unrelated request.' }];
  for (const rows of [differentTail, f.messages.slice(0, -2), [...f.messages, ...f.messages.slice(-2)]]) {
    const { sent, original } = await f.step({}, retry(rows));
    assert.equal(sent, original);
  }
  await assert.rejects(f.step({}, { ...current, duringStream: () => { throw new Error('stream interrupted'); } }), /stream interrupted/);
  const detached = await f.send(current);
  assert.equal(detached.sent, detached.original);
});
