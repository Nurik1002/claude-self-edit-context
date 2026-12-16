import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, mainBody } from './support.mjs';

const model = 'claude-opus-5-5-fast';
const preview = { dryRun: true, operations: [{ checkpoint: 'Build succeeded. Retain the screenshots.' }] };

function image(format, data) {
  return { type: 'image', source: { type: 'base64', media_type: `image/${format}`, data } };
}

// A solid 56 × 84 progressive JPEG. Add a valid comment after the JFIF header
// to change the file size without changing a single pixel.
function photo(commentBytes) {
  const original = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsO' +
    'CwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wgALCABUADgBAREA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/2gAIAQEA' +
    'AAABlQAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAABg/9oACAEBAAEFAhv/xAAUEAEAAAAAAAAAAAAAAAAA' +
    'AABg/9oACAEBAAY/Ahv/xAAUEAEAAAAAAAAAAAAAAAAAAABg/9oACAEBAAE/IRv/2gAIAQEAAAAQ/wD/AP8A/wD/' +
    'AP8A/wD/AP8A/wD/xAAUEAEAAAAAAAAAAAAAAAAAAABg/9oACAEBAAE/EBv/2Q==', 'base64');
  const comment = Buffer.alloc(commentBytes + 4, 65);
  comment.writeUInt16BE(0xfffe);
  comment.writeUInt16BE(commentBytes + 2, 2);
  const data = Buffer.concat([original.subarray(0, 20), comment, original.subarray(20)]);
  return image('jpeg', data.toString('base64'));
}

function read(id, content) {
  return [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: id } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
  ];
}

test('a large JPEG comment cannot force a checkpoint on a short conversation', async () => {
  const f = fixture({ history_tokens: 5000 });
  await f.start();
  f.messages[0].content = [photo(32000), { type: 'text', text: 'Check this build.' }];
  f.messages[2].content[0].content = 'ok '.repeat(1000);
  await f.send({ body: mainBody(f.messages, { model }) });
  const result = await f.tool('edit_context', preview);
  assert.equal(result.plan, undefined);
  assert.equal(result.savedChars, 0);
});

test('the same pixels give the same cut and estimate, and images survive delivery and undo', async () => {
  const estimates = [];
  for (const bytes of [1, 32000]) {
    const f = fixture({ history_tokens: 5000 });
    await f.start();
    f.messages[0].content = [image('gif', 'R0lGODlhOQAcAPAAAAAAAAAAACH5BAAAAAAALAAAAAA5ABwAAAImhI+py+0Po5y02ouz3rz7D4biSJbmiabqyrbuC8fyTNf2jef6zhcAOw==')];
    f.messages[2].content[0].content = 'a'.repeat(12000);
    f.messages.splice(3, 0, ...read('recent', 'b'.repeat(12000)),
      ...read('pictures', [photo(bytes), { type: 'text', text: 'Second page:' }, photo(bytes)]));
    const send = () => f.send({ body: mainBody(f.messages, { model }) });
    await send();
    const result = await f.tool('edit_context', preview, 'summary');
    const { checkpoint, plan } = result;
    assert.equal(checkpoint.steps, 1, 'keep the recent result that fits');
    assert.deepEqual(checkpoint.images, { count: 3, estimatedTokens: 15, fallbackCount: 0 });
    assert.ok(checkpoint.estimatedHistoryTokens > 3000 && checkpoint.estimatedHistoryTokens <= 5000);
    estimates.push(checkpoint.estimatedHistoryTokens);
    f.record('summary', preview, JSON.stringify(result));
    await send();
    await f.tool('edit_context', { apply: plan }, 'apply');
    f.receipt('apply', plan);
    const active = JSON.parse((await send()).sent.init.body).messages;
    assert.deepEqual(active, [f.messages[0], ...f.messages.slice(3)]);
    const undo = await f.tool('edit_context', { dryRun: true, operations: [{ restore: 'all' }] }, 'undo');
    await f.tool('edit_context', { apply: undo.plan }, 'restore');
    f.receipt('restore', undo.plan);
    assert.deepEqual(JSON.parse((await send()).sent.init.body).messages, f.messages);
  }
  assert.equal(estimates[0], estimates[1]);
});

test('the outgoing model sets the tile and long-edge limits; tool arguments are not images', async () => {
  const f = fixture();
  await f.start();
  f.messages[0].content = [
    // 1920 × 1080 lossless WebP, 3900 × 24 PNG, 124 × 48 lossy WebP, 45 × 45 extended WebP.
    image('webp', 'UklGRnoAAABXRUJQVlA4TG4AAAAvf8cNAQdQwChg/wMCkqT/+wMj+p/xn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z/97AQ=='),
    image('png', 'iVBORw0KGgoAAAANSUhEUgAADzwAAAAYAQAAAAAdQlc5AAAAIklEQVRo3u3BMQEAAADCoPVPbQwfoAAAAAAAAAAAAAAAeBot2AABWyOqPgAAAABJRU5ErkJggg=='),
    image('webp', 'UklGRj4AAABXRUJQVlA4IDIAAADwAwCdASp8ADAAPpFIoUylpCMiIWgAsBIJaQAACzIkSJEiRIkSJEfQAP74zuzigAAAAA=='),
    image('webp', 'UklGRnAAAABXRUJQVlA4WAoAAAAQAAAALAAALAAAQUxQSBAAAAABB9DZiAgACeH/ejGi/ykDVlA4IDoAAABwAwCdASotAC0APpFIn0ulpCKho4gAsBIJZwB2AAA5qPVKCAAA/uwmX/rQtCBz//5Sv58/IPhkAAAA'),
  ];
  f.messages[1].content[0].input = { example: photo(1) };
  for (const [name, expected] of [[model, 2691 + 92], ['claude-sonnet-4-5-20250929', 1560 + 56]]) {
    await f.step({ input_tokens: 2200, cache_read_input_tokens: 9000 }, { body: mainBody(f.messages, { model: name }) });
    const { history } = await f.tool('context_outline', { limit: 1 });
    assert.equal(history.inputTokens, 11200, 'provider usage already includes the images');
    assert.deepEqual(history.images, { count: 4, estimatedTokens: expected + 10 + 4, fallbackCount: 0 });
  }
});

test('external or unreadable images reserve a bounded allowance instead of charging encoded bytes', async () => {
  const f = fixture();
  await f.start();
  f.messages[0].content = [
    { type: 'image', source: { type: 'url', url: 'https://example.invalid/image.png' } },
    { type: 'image', source: { type: 'file', file_id: 'example' } },
    image('jpeg', '/9j/4P//'), image('png', '!'.repeat(120000)),
  ];
  await f.send({ body: mainBody(f.messages, { model }) });
  const { checkpoint } = await f.tool('edit_context', preview);
  assert.deepEqual(checkpoint.images, { count: 4, estimatedTokens: 19136, fallbackCount: 4 });
  assert.ok(checkpoint.estimatedHistoryTokens >= 19136 && checkpoint.estimatedHistoryTokens < 19500);
});
