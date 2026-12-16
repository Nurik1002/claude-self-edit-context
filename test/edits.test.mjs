import assert from 'node:assert/strict';
import test from 'node:test';
import { compilePlan, project } from '../plugins/self-edit-context/hooks/edits.js';
import { outline, readPage } from '../plugins/self-edit-context/hooks/inspect.js';
import { indexMessages } from '../plugins/self-edit-context/hooks/transcript.js';

const text = value => ({ type: 'text', text: value });
const call = id => ({ type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.md` } });
const result = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });
const row = (role, ...content) => ({ role, content });

function history() {
  return [
    row('user', text('Find the rules.')),
    row('assistant', call('a'), call('b')),
    row('user', result('a', 'old output '.repeat(500)), result('b', [text('unchanged')])),
    row('assistant', text('Original conclusion.')),
    row('user', text('Use those rules on the next file.')),
  ];
}

function run(view, ops, active = []) {
  const edits = compilePlan(view, active, ops);
  return { edits, messages: project(view, edits) };
}

test('folding one parallel result preserves the call, sibling, user rows, original and error flag', () => {
  const messages = history();
  messages[2].content[0].is_error = true;
  const copy = structuredClone(messages);
  const view = indexMessages(messages);
  const folded = run(view, [{ fold: 'call:a', note: 'read error: missing file' }]);
  assert.equal(folded.messages[1], messages[1]);
  assert.equal(folded.messages[2].content[1], messages[2].content[1]);
  assert.deepEqual(folded.messages[2].content[0], resultWithError());
  assert.deepEqual(messages, copy);
  assert.equal(readPage(view, folded.edits, 'call:a').text, resultWithError().content);
  assert.ok(readPage(view, [], 'call:a').text.startsWith('old output'));
  assert.equal(run(view, [{ restore: 'call:a' }], folded.edits).messages, messages);
  function resultWithError() {
    return { ...result('a', '[folded call:a] read error: missing file'), is_error: true };
  }
});

test('a closed range can cover multiple pairs and a conclusion; undo restores exact messages', () => {
  const messages = history();
  const view = indexMessages(messages);
  const [from, to] = [view.rows[1].id, view.rows[3].id];
  const operation = { foldRange: { from, to, note: 'Two reads confirmed the rule.' } };
  const folded = run(view, [operation]);
  assert.equal(folded.messages.length, 3);
  assert.equal(folded.messages[0], messages[0]);
  assert.equal(folded.messages[2], messages[4]);
  assert.match(folded.messages[1].content[0].text, /Two reads/);
  assert.match(readPage(view, folded.edits, 'call:b').text, /folded range/);
  assert.equal(run(view, [{ restore: from }], folded.edits).messages, messages);
  assert.throws(() => run(view, [{ foldRange: { from, to: from, note: 'incomplete' } }]), /split/);
  assert.throws(() => run(view, [operation, { fold: 'call:a', note: 'again' }]), /Overlapping/);
});

test('replacement and removal use stable IDs, preserve cache marks and refuse duplicates', () => {
  const messages = history();
  const view = indexMessages(messages);
  const id = `${view.rows[3].id}/b0`;
  const edits = compilePlan(view, [], [{ id, replacement: 'Shorter.' }]);
  messages[3].content[0].cache_control = { type: 'ephemeral' };
  assert.deepEqual(project(indexMessages(messages), edits)[3].content[0], { ...text('Shorter.'), cache_control: { type: 'ephemeral' } });
  assert.equal(run(view, [{ id, replacement: null }]).messages.length, 4);
  messages.push(row('assistant', text('Original conclusion.')), row('user', text('More work.')));
  assert.throws(() => project(indexMessages(messages), edits), /ambiguous/);
});

test('user text, current assistant, reminders, signed thinking and media are protected', () => {
  const messages = history();
  messages[3].content.push({ type: 'thinking', thinking: 'private', signature: 'signed' });
  messages.push(row('assistant', text('Still answering.')));
  let view = indexMessages(messages);
  for (const [i, slot] of [[0, 0], [3, 1], [5, 0]]) {
    assert.throws(() => run(view, [{ id: `${view.rows[i].id}/b${slot}`, replacement: null }]), /plain assistant text/);
  }
  assert.equal(readPage(view, [], `${view.rows[3].id}/b1`).text, '[thinking: protected]');
  assert.throws(() => run(view, [{ foldRange: { from: view.rows[1].id, to: view.rows[3].id, note: 'x' } }]), /thinking/);
  for (const content of [[{ type: 'image', source: { type: 'base64', data: 'example' } }], '<system-reminder>keep me</system-reminder>']) {
    messages[2].content[0].content = content;
    view = indexMessages(messages);
    assert.throws(() => run(view, [{ fold: 'call:a', note: 'skip' }]), /protected/);
  }
});

test('stale plans, open pairs, changed file paths and changed tool output never partially apply', () => {
  const messages = history();
  const view = indexMessages(messages);
  const edits = compilePlan(view, [], [{ fold: 'call:a', note: 'a' }, { fold: 'call:b', note: 'b' }]);
  for (const mutate of [
    changed => { changed[1].content[1].input.file_path = 'other'; },
    changed => { changed[2].content[1].content = 'new output'; },
    changed => { changed[2].content.pop(); },
    changed => { changed[2].content.push(changed[2].content[1]); },
  ]) {
    const changed = structuredClone(messages);
    mutate(changed);
    assert.throws(() => project(indexMessages(changed), edits));
    assert.equal(changed[2].content[0].content, messages[2].content[0].content);
  }
  assert.throws(() => run(indexMessages(messages.slice(0, 3)), [{ fold: 'call:a', note: 'newest pair' }]), /current/);
});

test('range witnesses reject interior edits even when endpoints have not moved', () => {
  const messages = history();
  const view = indexMessages(messages);
  const edits = compilePlan(view, [], [{ foldRange: { from: view.rows[1].id, to: view.rows[3].id, note: 'finished' } }]);
  messages[2].content[0].content = 'new result';
  assert.throws(() => project(indexMessages(messages), edits), /contents of the range changed/);
});

test('only a result prefix can be folded; attached reminders keep their exact text and structure', () => {
  const messages = history();
  const reminder = { ...text('<system-reminder>Keep this</system-reminder>'), cache_control: { type: 'ephemeral' } };
  const tail = text('Other protected context.');
  messages[2].content[0].content = [text('file contents'), reminder, tail];
  const view = indexMessages(messages);
  const folded = run(view, [{ fold: 'call:a', note: 'file read' }]);
  assert.deepEqual(folded.messages[2].content[0].content, [text('[folded call:a] file read'), reminder, tail]);
  assert.throws(() => run(view, [{ foldRange: { from: view.rows[1].id, to: view.rows[3].id, note: 'No' } }]), /protected/);
  for (const value of ['code mentions <system-reminder>inline</system-reminder>', '<system-reminder>no prefix</system-reminder>']) {
    messages[2].content[0].content = value;
    assert.throws(() => run(indexMessages(messages), [{ fold: 'call:a', note: 'No' }]), /protected/);
  }
});

test('outline and reads have bounded pages, including Unicode and empty reads', () => {
  const messages = history();
  messages[2].content[0].content = '🪁'.repeat(4000) + '終';
  const view = indexMessages(messages);
  assert.equal(outline(view, [], 1, 2).next, 3);
  assert.equal(outline(view, [], 0, 1).rows[0].id, view.rows[0].id);
  assert.throws(() => outline(view, [], 0, 100), /limit/);
  const first = readPage(view, [], 'call:a');
  assert.equal(first.next, 4000);
  assert.equal([...first.text].length, 4000);
  assert.deepEqual(readPage(view, [], 'call:a', first.next), { id: 'call:a', offset: 4000, text: '終', next: null });
  assert.equal(readPage(view, [], 'call:a', 9000).text, '');
});
