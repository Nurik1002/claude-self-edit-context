import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from '../plugins/self-edit-context/hooks/register.js';

const prefix = 'mcp__self-edit-context__';
const edit = `${prefix}edit_context`;
const endpoint = 'https://api.anthropic.com/v1/messages?beta=true';
const logs = 'Successful build.\n'.repeat(1000);

function fixture(options) {
  let owner = 'main-session';
  const stored = new Map();
  let readable = true;
  const reminders = [];
  let append = async message => { reminders.push(message); return { uuid: `note-${reminders.length}` }; };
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
  }, options);
  const $ = {
    tool: { register: async tool => { tools.push(tool); } },
    session: { id: async () => owner, messages: async () => messages, append: ({ message }) => append(message) },
    state: {
      get: async ({ key }) => {
        if (!readable) throw new Error('Session state unavailable.');
        return stored.get(key) ?? { version: 0 };
      },
      set: async ({ key }, data, options) => {
        assert.equal(options.lasts, 'transcript');
        const version = stored.get(key)?.version ?? 0;
        if (options.ifVersion !== version) return { isSet: false, version };
        stored.set(key, { value: structuredClone(data), version: version + 1 });
        return { isSet: true, version: version + 1 };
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
  async function send({ url = endpoint, origin = 'engine', body, headers = {}, method = 'POST', status = 200 } = {}) {
    const raw = body ?? JSON.stringify({ model: 'claude', tools: tools.map(({ name }) => ({ name: prefix + name })), messages, stream: true });
    const original = { url, init: { method, headers, body: raw, compress: 'gzip' } };
    let sent;
    const response = { value: { status, isStreaming: true, sendIndex: 1 } };
    const next = Object.assign(async event => { assert.equal(sent, undefined); sent = event; return response; }, { origin: { plugin: origin } });
    assert.equal(await handlers.get('http.fetch:')($, original, next), response);
    return { original, sent };
  }
  async function step(usage, { agentId, ...request } = {}) {
    const response = { usage };
    async function* next() {
      await send(request);
      yield 'stream chunk';
      return response;
    }
    const stream = handlers.get('turn.step:')($, { agentId }, next);
    assert.deepEqual(await stream.next(), { value: 'stream chunk', done: false });
    const end = await stream.next();
    assert.equal(end.done, true);
    assert.equal(end.value, response);
  }
  return { start, send, step, tool, receipt, messages, reminders, setAppend: fn => { append = fn; },
    changeSession: id => { owner = id; }, loseState: () => { readable = false; } };
}

const fold = { dryRun: true, operations: [{ fold: 'call:t-build', note: 'Build succeeded.' }] };

function mainBody(messages) {
  const tools = ['context_read', 'context_outline', 'edit_context'].map(name => ({ name: prefix + name }));
  return JSON.stringify({ messages, tools, stream: true });
}

test('a resumed chat previews only the verified part of a batch and reports the actual delivery', async () => {
  const f = fixture();
  await f.start();
  f.messages[1].content.push({ type: 'tool_use', id: 't-file', name: 'Read', input: { file_path: 'build.log' } });
  f.messages[2].content.push({ type: 'tool_result', tool_use_id: 't-file', content: logs });
  function outbound() {
    const messages = structuredClone(f.messages);
    messages[1].content[0].input.command = 'cd /another/directory && make';
    return mainBody(messages);
  }
  await f.send({ body: outbound() });
  const unsafe = await f.tool('edit_context', fold, 'unsafe');
  assert.equal(unsafe.plan, undefined);
  assert.deepEqual(unsafe.skipped.map(x => x.id), ['call:t-build']);
  const ops = [...fold.operations, { fold: 'call:t-file', note: 'Log confirms the build.' }];
  const preview = await f.tool('edit_context', { dryRun: true, operations: ops }, 'mixed');
  assert.deepEqual(preview.activeAfter, ['call:t-file']);
  assert.deepEqual(preview.skipped.map(x => x.id), ['call:t-build']);
  assert.ok(preview.savedChars < logs.length + 1100 && preview.savedChars > logs.length - 100);
  await f.tool('edit_context', { apply: preview.plan }, 'accepted');
  f.receipt('accepted', preview.plan);
  const body = outbound();
  const { sent } = await f.send({ body });
  const wire = JSON.parse(sent.init.body).messages;
  assert.equal(wire[1].content[0].input.command, 'cd /another/directory && make');
  assert.equal(wire[2].content[0].content, logs);
  assert.match(wire[2].content[1].content, /folded call:t-file/);
  await f.step({ input_tokens: 120 }, { body });
  await f.step({ input_tokens: 120 }, { body });
  const outline = await f.tool('context_outline', {});
  assert.equal(outline.delivery.status, 'sent');
  assert.equal(outline.delivery.savedChars, body.length - sent.init.body.length);
  assert.equal(f.reminders.length, 1);
  assert.match(f.reminders[0].content[0].text, /sent/i);
});

test('a preview is rechecked at apply; a later wire-only change fails closed and warns once', async () => {
  const f = fixture();
  await f.start();
  await f.send();
  const preview = await f.tool('edit_context', fold, 'preview');
  function changed() {
    const messages = structuredClone(f.messages);
    messages[2].content[0].content = 'Changed only in the outgoing request.';
    return mainBody(messages);
  }
  await f.send({ body: changed() });
  assert.match((await f.tool('edit_context', { apply: preview.plan }, 'early')).error, /outgoing request/i);
  await f.send();
  await f.tool('edit_context', { apply: preview.plan }, 'apply');
  f.receipt('apply', preview.plan);
  await f.step({ input_tokens: 5000 }, { body: changed() });
  await f.step({ input_tokens: 5100 }, { body: changed() });
  assert.equal(f.reminders.length, 1);
  assert.match(f.reminders[0].content[0].text, /not sent/i);
  const outline = await f.tool('context_outline', {});
  assert.equal(outline.delivery.status, 'not sent');
  assert.match(outline.warning, /changed/i);
  assert.equal((await f.tool('context_read', { id: 'call:t-build' })).text, logs.slice(0, 4000));
  const restore = await f.tool('edit_context', { dryRun: true, operations: [{ restore: 'all' }] }, 'restore');
  assert.deepEqual((await f.tool('edit_context', { apply: restore.plan }, 'undo')).active, []);
});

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

test('only a successful provider response confirms delivery; notices follow each change once', async () => {
  const f = fixture();
  await f.start();
  await f.send();
  const preview = await f.tool('edit_context', fold, 'p');
  await f.tool('edit_context', { apply: preview.plan }, 'accept');
  f.receipt('accept', preview.plan);
  await f.step({}, { status: 429 });
  const rejected = await f.tool('context_outline', {});
  assert.equal(rejected.delivery.status, 'not sent');
  assert.equal(rejected.delivery.savedChars, 0);
  assert.match(rejected.warning, /HTTP 429/);
  await f.step({ input_tokens: 20 });
  await f.step({ input_tokens: 25 });
  assert.equal((await f.tool('context_outline', {})).delivery.status, 'sent');
  await f.step({}, { url: 'https://example.invalid/v1/messages' });
  assert.equal((await f.tool('context_outline', {})).delivery.status, 'not sent');
  assert.equal(f.reminders.length, 3);
});

test('retrying a restore whose receipt was lost can confirm that originals reached the provider', async () => {
  const f = fixture();
  await f.start();
  await f.send();
  const preview = await f.tool('edit_context', fold, 'p');
  await f.tool('edit_context', { apply: preview.plan }, 'a');
  f.receipt('a', preview.plan);
  await f.send();
  const restore = await f.tool('edit_context', { dryRun: true, operations: [{ restore: 'all' }] }, 'r');
  await f.tool('edit_context', { apply: restore.plan }, 'lost');
  await f.tool('edit_context', { apply: restore.plan }, 'retry');
  f.receipt('retry', restore.plan);
  const { original, sent } = await f.send();
  assert.equal(sent, original);
  assert.equal((await f.tool('context_outline', {})).delivery.status, 'restored');
});

test('a Foundry read folds and restores when Claude promotes its attached reminder to a system row', async () => {
  const f = fixture();
  await f.start();
  await f.send();
  const reminder = '<system-reminder>Keep the project rules.</system-reminder>';
  f.messages[1].content[0].caller = { type: 'direct' };
  // Claude trims the tool's trailing whitespace before attaching a reminder.
  f.messages[2].content[0].content = `${logs.trimEnd()}\n\n${reminder}`;
  const plan = await f.tool('edit_context', fold, 'preview');
  assert.ok(plan.savedChars > 0, JSON.stringify(plan));
  await f.tool('edit_context', { apply: plan.plan }, 'apply');
  f.receipt('apply', plan.plan);
  const folded = '[folded call:t-build] Build succeeded.';
  assert.ok((await f.tool('context_read', { id: 'call:t-build' })).text.startsWith('Successful build.'));

  const messages = structuredClone(f.messages);
  delete messages[1].content[0].caller;
  messages[2].content[0].content = `${logs.trimEnd()}\t`;
  messages.splice(3, 0, { role: 'system', content: [{ type: 'text', text: reminder }] });
  const body = JSON.stringify({ model: 'claude', messages, tools: ['context_read', 'context_outline', 'edit_context'].map(name => ({ name: prefix + name })) });
  const route = { url: 'https://sample.services.ai.azure.com/anthropic/v1/messages', body };
  const sent = await f.send(route);
  const projected = JSON.parse(sent.sent.init.body).messages;
  assert.deepEqual(projected, messages.map((m, i) => i === 2 ? { ...m, content: [{ ...m.content[0], content: `${folded}\t` }] } : m));
  assert.equal((await f.tool('context_outline', {})).transport, 'projected');
  assert.equal((await f.tool('context_read', { id: 'call:t-build' })).text, `${folded}\n\n${reminder}`);
  const undo = await f.tool('edit_context', { dryRun: true, operations: [{ restore: 'all' }] }, 'undo');
  await f.tool('edit_context', { apply: undo.plan }, 'restore');
  assert.equal((await f.send(route)).sent.init.body, body);
});

test('at 500,000 input tokens the main loop queues one reminder; crossing again re-arms it', async () => {
  const f = fixture();
  await f.start();
  // These two large requests must not be added together. Neither output nor
  // the lifetime split of cache writes belongs in the per-request input count.
  const almost = { input_tokens: 9, cache_creation_input_tokens: 9990, cache_read_input_tokens: 490000,
    output_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 9990 } };
  await f.step(almost);
  await f.step(almost);
  assert.equal(f.reminders.length, 0);
  const exact = { ...almost, input_tokens: 10 };
  await Promise.all([f.step(exact), f.step(exact)]);
  await f.step({ input_tokens: 510000 });
  assert.equal(f.reminders.length, 1);
  assert.equal(f.reminders[0].type, 'user');
  assert.match(f.reminders[0].content[0].text, /500000 input tokens/);
  await f.step(almost);
  await f.step(exact);
  assert.equal(f.reminders.length, 2);
});

test('threshold excludes child agents, other endpoints and the disabled setting; forks have their own crossing', async () => {
  const f = fixture({ threshold_tokens: 20000 });
  await f.start();
  const usage = { input_tokens: 20244 };
  await f.step(usage, { agentId: 'child' });
  await f.step(usage, { url: 'https://example.invalid/v1/messages' });
  assert.equal(f.reminders.length, 0);
  await f.step(usage);
  f.changeSession('fork');
  await f.step(usage);
  assert.equal(f.reminders.length, 2);
  const disabled = fixture({ threshold_tokens: 0 });
  await disabled.start();
  await disabled.step({ input_tokens: 1000000 });
  assert.equal(disabled.reminders.length, 0);
});

test('a refused or failed reminder can be retried without interrupting the model stream', async () => {
  const f = fixture();
  await f.start();
  let tries = 0;
  f.setAppend(async () => {
    tries++;
    if (tries === 1) return { deny: 'blocked' };
    if (tries === 2) throw new Error('busy');
    return { uuid: 'note' };
  });
  for (let i = 0; i < 4; i++) await f.step({ input_tokens: 500000 });
  assert.equal(tries, 3);
  f.loseState();
  await f.step({ input_tokens: 600000 });
  assert.equal(tries, 3);
});

test('a one-prompt range can shorten completed results without losing thinking, reminders or a live pair', async () => {
  const f = fixture();
  await f.start();
  const reminder = '<system-reminder>Retain this instruction.</system-reminder>';
  f.messages[1].content.unshift({ type: 'thinking', thinking: 'protected', signature: 'signed' });
  f.messages[2].content[0].content += `\n${reminder}`;
  f.messages.splice(3, 2);
  for (const id of ['done', 'live']) {
    f.messages.push({ role: 'assistant', content: [{ type: 'tool_use', name: 'Read', id, input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: logs.repeat(2) }] });
  }
  await f.send();
  const { candidates, rows } = await f.tool('context_outline', {});
  assert.deepEqual(candidates.map(c => c.fold), ['call:done', 'call:t-build']);
  const range = { from: rows[1].id, to: rows[5].id, note: 'Build and review are complete.' };
  const plan = await f.tool('edit_context', { dryRun: true, operations: [{ foldRange: range }] }, 'one-prompt');
  assert.deepEqual(plan.resultOnly[0].folds, plan.activeAfter);
  assert.deepEqual(plan.activeAfter.toSorted(), ['call:done', 'call:t-build']);
  const before = await f.send();
  assert.equal(before.sent, before.original);
  await f.tool('edit_context', { apply: plan.plan }, 'apply');
  f.receipt('apply', plan.plan);
  const projected = JSON.parse((await f.send()).sent.init.body).messages;
  assert.ok(projected[2].content[0].content.endsWith(`\n${reminder}`));
  assert.equal(JSON.stringify(projected).split(range.note).length, 2);
  for (const i of [2, 4]) {
    assert.match(projected[i].content[0].content, /folded call:/);
    projected[i] = f.messages[i];
  }
  assert.deepEqual(projected, f.messages);
  // The receipt starts a new step. The former live pair is now complete,
  // but the applied plan must still cover only the two previewed results.
  assert.deepEqual((await f.tool('context_outline', {})).candidates.map(c => c.fold), ['call:live']);
  const undo = await f.tool('edit_context', { dryRun: true, operations: [{ restore: plan.activeAfter[0] }] }, 'undo');
  await f.tool('edit_context', { apply: undo.plan }, 'undo-apply');
  f.receipt('undo-apply', undo.plan);
  await f.send();
  assert.ok((await f.tool('context_read', { id: plan.activeAfter[1] })).text.includes(range.note));
});

test('the shortlist covers older pages and a wide range only offers verified pairs wholly inside it', async () => {
  const f = fixture();
  await f.start();
  f.messages.splice(3, 2);
  for (let i = 0; i < 70; i++) {
    f.messages.push({ role: 'assistant', content: [{ type: 'tool_use', name: 'Read', id: `r${i}`, input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'x'.repeat(1000 - i) }] });
  }
  f.messages.push({ role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Continue.' });
  const wire = structuredClone(f.messages);
  wire[4].content[0].content = 'Changed output';
  await f.send({ body: mainBody(wire) });
  const latest = await f.tool('context_outline', { limit: 3 });
  assert.deepEqual(latest.candidates.map(c => c.fold), ['call:t-build', 'call:r1', 'call:r2', 'call:r3', 'call:r4']);
  const { rows } = await f.tool('context_outline', { start: 3, limit: 1 });
  const request = { foldRange: { from: rows[0].id, to: latest.rows[0].id, note: 'Inspected the reports.' } };
  const plan = await f.tool('edit_context', { dryRun: true, operations: [request] });
  assert.deepEqual(plan.activeAfter, ['call:r1', 'call:r2', 'call:r3', 'call:r4', 'call:r5']);
  assert.ok(plan.savedChars > 0);
});

test('a protected or stale proposal gives usable alternatives and cannot cancel a verified sibling', async () => {
  const f = fixture();
  await f.start();
  f.messages[1].content.push({ type: 'tool_use', name: 'Read', id: 'media', input: {} });
  f.messages[2].content.push({ type: 'tool_result', tool_use_id: 'media', content: [{ type: 'image' }] });
  await f.send();
  const { rows } = await f.tool('context_outline', {});
  const operations = [
    { fold: 'call:media', note: 'No.' }, { fold: 'call:missing', note: 'Gone.' },
    { id: rows[0].blocks[0].id, replacement: null },
  ];
  const none = await f.tool('edit_context', { dryRun: true, operations });
  assert.equal(none.plan, undefined);
  assert.deepEqual(none.candidates.map(c => c.fold), ['call:t-build']);
  operations.push({ fold: none.candidates[0].fold, note: 'Checked the build.' });
  const plan = await f.tool('edit_context', { dryRun: true, operations });
  assert.deepEqual(plan.activeAfter, ['call:t-build']);
  assert.equal(plan.skipped.length, 3);
});

test('a six-million-character Foundry request crosses 500k and accepts a verified edit', async () => {
  const f = fixture();
  await f.start();
  f.messages[2].content[0].content = logs.repeat(340);
  const route = { url: 'https://sample.services.ai.azure.com/anthropic/v1/messages' };
  await f.step({ input_tokens: 31, cache_read_input_tokens: 500000 }, route);
  assert.equal(f.reminders.length, 1);
  const plan = await f.tool('edit_context', fold, 'large');
  assert.ok(plan.savedChars > 6000000);
  await f.tool('edit_context', { apply: plan.plan }, 'apply');
  f.receipt('apply', plan.plan);
  const { sent } = await f.send(route);
  assert.match(JSON.parse(sent.init.body).messages[2].content[0].content, /folded call:t-build/);
});

test('a main step beyond the index limit still reports usage once and never projects unverified data', async () => {
  const f = fixture();
  await f.start();
  const body = mainBody(Array(4097).fill({ role: 'user', content: 'unchanged' }));
  for (let i = 0; i < 2; i++) await f.step({ input_tokens: 500000 }, { body });
  assert.equal(f.reminders.length, 1);
  assert.match(f.reminders[0].content[0].text, /unavailable/i);
  assert.deepEqual((await f.tool('context_outline', {})).candidates, []);
  const { original, sent } = await f.send({ body });
  assert.equal(sent, original);
});
