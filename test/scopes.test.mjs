import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, prefix } from './support.mjs';

const calls = [
  { tool: prefix + 'context_outline', limit: 1 },
  { tool: prefix + 'context_read', id: 'call:t-build', source: 'original' },
  { tool: prefix + 'edit_context', dryRun: true, operations: [{ restore: 'all' }] },
];

test('a call from another mod goes to the host unchanged and cannot create a pending plan', async () => {
  const f = fixture();
  await f.start();
  const response = { deny: 'No underlying tool' };
  for (const input of calls) {
    const event = Object.freeze({ ...input, tool_use_id: 'foreign' });
    const next = Object.assign(allowed => {
      assert.equal(allowed, event);
      return response;
    }, { origin: { plugin: 'another-mod' } });
    assert.equal(await f.runTool(event, next), response);
  }
  assert.equal((await f.tool('context_outline', {})).pending, null);
});

test('a host agent origin alone is enough to refuse access to the main conversation', async () => {
  const f = fixture();
  await f.start();
  const next = Object.assign(() => assert.fail('Child calls must be denied.'), { origin: { plugin: 'engine', agentId: 'child' } });
  for (const input of calls) {
    const reply = await f.runTool({ ...input, tool_use_id: 'child-call' }, next);
    assert.match(reply.deny, /main conversation/);
  }
});

test('an ordinary projection leaves unrelated header values in the host’s original map', async () => {
  const f = fixture();
  await f.start();
  let reads = 0;
  const headers = Object.freeze({
    'X-Claude-Code-Request-Class': 'main',
    get 'X-Unrelated'() { reads++; return '[redacted]'; },
  });
  await f.send({ headers });
  const preview = await f.tool('edit_context', { dryRun: true, operations: [{ fold: 'call:t-build', note: 'Build passed.' }] }, 'preview');
  await f.tool('edit_context', { apply: preview.plan }, 'apply');
  f.receipt('apply', preview.plan);
  const { sent } = await f.send({ headers });
  assert.match(sent.init.body, /folded call:t-build/);
  assert.equal(reads, 0);
  assert.equal(sent.init.headers, headers);
});
