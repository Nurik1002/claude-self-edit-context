import assert from 'node:assert/strict';
import test from 'node:test';
import { editInput } from '../plugins/self-edit-context/hooks/schema.js';
import { fixture, logs, mainBody } from './support.mjs';

const dir = '/work/project';
const directories = { cwd: dir, root: dir };
const checkpoint = note => ({ dryRun: true, operations: [{ checkpoint: note }] });
const preview = checkpoint('Build and edits complete.');
const localEdit = { file_path: '/work/project/readme', old_string: 'first', new_string: 'second', replace_all: false };
const wireEdit = { file_path: localEdit.file_path, old_string: 'first', new_string: 'second' };

async function setup(local = { command: 'make' }, name = 'Bash') {
  const f = fixture();
  f.setDirectories(directories);
  await f.start();
  Object.assign(f.messages[1].content[0], { name, input: local });
  f.messages[2].content[0].content = logs.repeat(5);
  return f;
}

function route(f, input) {
  const messages = structuredClone(f.messages);
  messages[1].content[0].input = input;
  return { body: mainBody(messages) };
}

test('a checkpoint binds both exact versions of a host-rendered command or default Edit option', async () => {
  for (const [name, local, wire] of [['Bash', { command: 'make' }, { command: `cd ${dir} && make` }], ['Edit', localEdit, wireEdit]]) {
    const f = await setup(local, name);
    await f.send(route(f, wire));
    const fold = { dryRun: true, operations: [{ fold: 'call:t-build', note: 'Done.' }] };
    assert.equal((await f.tool('edit_context', fold, 'individual')).plan, undefined);
    const plan = await f.tool('edit_context', preview, 'preview');
    assert.equal(plan.checkpoint?.toolPairs, 1, JSON.stringify(plan));
    f.record('preview', preview, JSON.stringify(plan));
    await f.send(route(f, wire));
    assert.ok((await f.tool('edit_context', { apply: plan.plan }, 'apply')).active);
    f.receipt('apply', plan.plan);
    const { sent } = await f.send(route(f, wire));
    assert.equal(sent.init.body.includes('t-build'), false);
    assert.deepEqual(f.messages[1].content[0].input, local);
    const undo = await f.tool('edit_context', { dryRun: true, operations: [{ restore: 'all' }] }, 'undo');
    await f.tool('edit_context', { apply: undo.plan }, 'restore');
    f.receipt('restore', undo.plan);
    const restored = await f.send(route(f, wire));
    assert.deepEqual(JSON.parse(restored.sent.init.body).messages[1].content[0].input, wire);
  }
});

test('an unknown, changed, ambiguous or nonliteral directory never qualifies an old step', async () => {
  for (const [cwd, root, added] of [[dir, dir, '/elsewhere'], [dir, '/work', dir], [dir, dir + '/nested', dir],
    [undefined, undefined, dir], ...['/work/a b', '/work/$dir', '/work/../project', '/work/a;pwd', 'relative'].map(d => [d, d, d])]) {
    const f = await setup();
    f.setDirectories({ cwd, root });
    await f.send(route(f, { command: `cd ${added} && make` }));
    assert.equal((await f.tool('edit_context', preview)).plan, undefined);
  }
});

test('host formatting never excuses a changed command, option, result, error or protected sibling', async () => {
  for (const [name, local, sent] of [
    ['Edit', { ...localEdit, replace_all: true }, wireEdit], ['Edit', localEdit, { ...wireEdit, new_string: 'changed' }],
    ['Other', localEdit, wireEdit], ['Bash', { command: 'make' }, { command: `cd ${dir} && make install` }],
    ['Bash', { command: 'make', timeout: 100 }, { command: `cd ${dir} && make` }],
  ]) {
    const f = await setup(local, name);
    await f.send(route(f, sent));
    assert.equal((await f.tool('edit_context', preview)).plan, undefined);
  }
  for (const mutate of [
    messages => { messages[2].content[0].is_error = true; },
    messages => { messages[2].content[0].content += 'Changed.'; },
    messages => { messages[2].content[0].content += '\n<system-reminder>Keep me.</system-reminder>'; },
    messages => {
      messages[1].content.push({ type: 'tool_use', id: 'other', name: 'Read', input: {} });
      messages[2].content.push({ type: 'tool_result', tool_use_id: 'other', content: [{ type: 'image' }] });
    },
  ]) {
    const f = await setup();
    const body = JSON.parse(route(f, { command: `cd ${dir} && make` }).body);
    mutate(body.messages);
    await f.send({ body: JSON.stringify(body) });
    assert.equal((await f.tool('edit_context', preview)).plan, undefined);
  }
});

test('a changed representation at apply or send invalidates an approved selection', async () => {
  const f = await setup();
  const wire = { command: `cd ${dir} && make` };
  await f.send(route(f, wire));
  const plan = await f.tool('edit_context', preview, 'preview');
  assert.ok(plan.plan);
  f.record('preview', preview, JSON.stringify(plan));
  await f.send();
  assert.match((await f.tool('edit_context', { apply: plan.plan }, 'changed')).error, /changed/i);
  await f.send(route(f, wire));
  f.messages[1].content[0].input.command = 'other';
  assert.match((await f.tool('edit_context', { apply: plan.plan }, 'local')).error, /changed/i);
  f.messages[1].content[0].input.command = 'make';
  await f.tool('edit_context', { apply: plan.plan }, 'apply');
  f.receipt('apply', plan.plan);
  const changed = await f.send();
  assert.equal(changed.sent, changed.original);
  assert.equal((await f.tool('context_outline', {})).delivery.status, 'not sent');
});

test('only a checkpoint permits a longer complete note and never truncates it', async () => {
  const f = await setup();
  await f.send();
  const note = 'x'.repeat(11999) + '!';
  const input = checkpoint(note);
  const result = await f.tool('edit_context', input, 'long');
  assert.ok(result.plan, JSON.stringify(result));
  const schemas = editInput.properties.operations.items.oneOf.map(op => op.properties);
  assert.equal(schemas.find(op => op.checkpoint).checkpoint.maxLength, 12000);
  assert.equal(schemas.find(op => op.foldRange).foldRange.properties.note.maxLength, 8000);
  assert.equal(schemas.find(op => op.fold).note.maxLength, 2000);
  assert.match((await f.tool('edit_context', checkpoint(note + '!'), 'too-long')).error, /12001.*12000/);
  f.record('long', input, JSON.stringify(result));
  await f.send();
  await f.tool('edit_context', { apply: result.plan }, 'apply');
  f.receipt('apply', result.plan);
  const { sent } = await f.send();
  assert.equal(sent.init.body.split(note).length, 2);
  const page = await f.tool('context_read', { id: result.checkpoint.id, offset: 8000 });
  assert.equal(page.text, note.slice(8000));
});
