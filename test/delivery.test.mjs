import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from '../plugins/self-edit-context/hooks/register.js';

const prefix = 'mcp__self-edit-context__';
const edit = `${prefix}edit_context`;
const endpoint = 'https://api.anthropic.com/v1/messages?beta=true';
const logs = 'Successful build.\n'.repeat(1000);

function fixture() {
  let owner = 'main-session';
  let value;
  let version = 0;
  let readable = true;
  const tools = [];
  const handlers = new Map();
  const messages = [
    { role: 'user', content: 'Check the build.' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't-build', name: 'Bash', input: { command: 'make' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-build', content: logs }] },
    { role: 'assistant', content: 'Build complete.' },
    { role: 'user', content: 'Summarize it.' },
  ];
  register((event, matcher, callback) => {
    handlers.set(`${event}:${matcher.tool ?? ''}`, callback ?? matcher);
  });
  const $ = {
    tool: { register: async tool => { tools.push(tool); } },
    session: { id: async () => owner, messages: async () => messages },
    state: {
      get: async () => {
        if (!readable) throw new Error('Session state unavailable.');
        return { version, value };
      },
      set: async (key, data, options) => {
        assert.equal(options.lasts, 'transcript');
        if (options.ifVersion !== version) return { isSet: false, version };
        value = structuredClone(data);
        return { isSet: true, version: ++version };
      },
    },
  };
  async function start() {
    await handlers.get('session.start:')($, {}, async () => ({}));
    assert.equal(tools.length, 3);
    assert.ok(tools.every(tool => tool.isDeferred === false));
  }
  async function tool(name, args, id = 'tool-test') {
    assert.ok(!handlers.has(`tool.call:${prefix}${name}`), 'Do not answer tools ahead of Claude Code permission checks.');
    const answer = await handlers.get(`tool.run:${prefix}${name}`)($, { tool: prefix + name, tool_use_id: id, ...args });
    return answer.deny ? answer : JSON.parse(answer.result);
  }
  function receipt(id, planId) {
    messages.push(
      { role: 'assistant', content: [{ type: 'tool_use', name: edit, id, input: { apply: planId } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'accepted' }] },
    );
  }
  async function send({ url = endpoint, origin = 'engine', body, headers = {}, method = 'POST' } = {}) {
    const raw = body ?? JSON.stringify({ model: 'claude', tools: tools.map(({ name }) => ({ name: prefix + name })), messages, stream: true });
    const original = { url, init: { method, headers, body: raw, compress: 'gzip' } };
    let sent;
    const response = { value: { status: 200, isStreaming: true, sendIndex: 1 } };
    const next = Object.assign(async event => { assert.equal(sent, undefined); sent = event; return response; }, { origin: { plugin: origin } });
    assert.equal(await handlers.get('http.fetch:')($, original, next), response);
    return { original, sent };
  }
  return { start, send, tool, receipt, messages, changeSession: id => { owner = id; }, loseState: () => { readable = false; } };
}

const fold = { dryRun: true, operations: [{ fold: 'call:t-build', note: 'Build succeeded.' }] };

test('main path from registration and preview to sent body, read-original and undo', async () => {
  const f = fixture();
  await f.start();
  const initial = await f.send();
  assert.equal(initial.sent, initial.original);
  const preview = await f.tool('edit_context', fold, 'preview');
  assert.ok(preview.savedChars > 1000);
  const unchanged = await f.send();
  assert.equal(unchanged.sent, unchanged.original);
  assert.equal((await f.tool('edit_context', { apply: preview.plan }, 'apply1')).active.length, 1);
  const noReceipt = await f.send();
  assert.equal(noReceipt.sent, noReceipt.original);
  f.receipt('apply1', preview.plan);
  for (const url of [endpoint, 'https://example-resource.services.ai.azure.com/anthropic/v1/messages']) {
    const { sent, original } = await f.send({ url, headers: { 'x-api-key': '[redacted]', 'Content-Length': '123' } });
    assert.equal(sent.url, original.url);
    assert.equal(sent.init.compress, 'gzip');
    assert.equal(sent.init.headers['x-api-key'], '[redacted]');
    assert.equal(sent.init.headers['Content-Length'], undefined);
    assert.match(JSON.parse(sent.init.body).messages[2].content[0].content, /folded call:t-build/);
    assert.equal(JSON.parse(original.init.body).messages[2].content[0].content, logs);
  }
  assert.match((await f.tool('context_outline', {})).transport, /projected/);
  assert.equal((await f.tool('context_read', { id: 'call:t-build', source: 'original' })).text, logs.slice(0, 4000));
  const undo = await f.tool('edit_context', { operations: [{ restore: 'all' }], dryRun: true }, 'undo');
  await f.tool('edit_context', { apply: undo.plan }, 'applyUndo');
  const restored = await f.send();
  assert.equal(restored.original, restored.sent);
});

test('only the current main chat can apply; requests outside the two routes pass through', async () => {
  const f = fixture();
  await f.start();
  for (const tool of ['context_read', 'context_outline', 'edit_context']) {
    assert.match((await f.tool(tool, { agentId: 'child' })).deny, /main conversation/);
  }
  await f.send();
  const plan = await f.tool('edit_context', fold, 'p');
  await f.tool('edit_context', { apply: plan.plan }, 'a');
  f.receipt('a', plan.plan);
  for (const args of [
    { url: 'https://api.anthropic.com.example/v1/messages' },
    { url: 'https://example.services.ai.azure.com/anthropic/v1/messages/count_tokens' },
    { origin: 'another-plugin' }, { body: '{}' }, { body: 'invalid' }, { body: { base64: 'example' } },
    { body: JSON.stringify({ tools: [], messages: f.messages }) }, { method: 'GET' },
  ]) {
    const other = await f.send(args);
    assert.equal(other.sent, other.original);
  }
  f.changeSession('fork-of-main');
  const forked = await f.send();
  assert.equal(forked.sent, forked.original);
  assert.deepEqual((await f.tool('context_outline', {})).active, []);
  assert.match((await f.tool('edit_context', { apply: plan.plan })).error, /superseded/);
});

test('a changed source or missing apply receipt falls back to the original; stale edits can be cleared', async () => {
  const f = fixture();
  await f.start();
  await f.send();
  const plan = await f.tool('edit_context', fold, 'p2');
  await f.tool('edit_context', { apply: plan.plan }, 'a2');
  f.receipt('a2', plan.plan);
  f.messages[2].content[0].content = 'a different build';
  const stale = await f.send();
  assert.equal(stale.sent, stale.original);
  assert.match((await f.tool('context_outline', {})).warning, /changed/);
  f.messages.splice(-2);
  assert.match((await f.tool('context_outline', {})).warning, /receipt absent/);
  const restore = await f.tool('edit_context', { dryRun: true, operations: [{ restore: 'all' }] }, 'r2');
  assert.deepEqual((await f.tool('edit_context', { apply: restore.plan })).active, []);
});

test('previews race safely, superseded plans fail, applying the winning plan is idempotent', async () => {
  const f = fixture();
  await f.start();
  await f.send();
  const concurrent = await Promise.all(['race1', 'race2'].map(id => f.tool('edit_context', fold, id)));
  assert.equal(concurrent.filter(reply => reply.plan).length, 1);
  assert.ok(concurrent.some(reply => reply.error?.includes('concurrent')));
  const older = concurrent.find(reply => reply.plan).plan;
  const newer = await f.tool('edit_context', fold, 'newer');
  assert.match((await f.tool('edit_context', { apply: older })).error, /superseded/);
  await f.tool('edit_context', { apply: newer.plan }, 'winner');
  assert.equal((await f.tool('edit_context', { apply: newer.plan }, 'retry')).status, 'already accepted');
  f.receipt('retry', newer.plan);
  const { sent } = await f.send();
  assert.match(JSON.parse(sent.init.body).messages[2].content[0].content, /folded call:t-build/);
});

test('an unavailable state store passes the original model request through', async () => {
  const f = fixture();
  await f.start();
  f.loseState();
  const { sent, original } = await f.send();
  assert.equal(sent, original);
});
