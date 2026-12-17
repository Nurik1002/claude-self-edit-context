import assert from 'node:assert/strict';
import test from 'node:test';
import { compilePlan, project } from '../plugins/self-edit-context/hooks/edits.js';
import { outline, readPage } from '../plugins/self-edit-context/hooks/inspect.js';
import { outgoingTargets } from '../plugins/self-edit-context/hooks/outgoing.js';
import { candidates, previewPlan } from '../plugins/self-edit-context/hooks/preview.js';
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

test('a unique tool block can name its exact pair; other blocks and ambiguous rows cannot', () => {
  const messages = history();
  const view = indexMessages(messages);
  for (const row of [view.rows[1], view.rows[2]]) {
    const { edits, messages: sent } = run(view, [{ fold: `${row.id}/b1`, note: 'Second result.' }]);
    assert.equal(edits[0].id, 'call:b');
    assert.equal(sent[2].content[0], messages[2].content[0]);
    assert.match(sent[2].content[1].content[0].text, /folded call:b/);
  }
  for (const row of [view.rows[0], view.rows[3]]) {
    assert.throws(() => run(view, [{ fold: `${row.id}/b0`, note: 'Wrong kind.' }]), /tool/i);
  }
  messages.push(structuredClone(messages[2]));
  assert.throws(() => run(indexMessages(messages), [{ fold: `${view.rows[2].id}/b0`, note: 'Duplicate.' }]), /ambiguous/);
});

test('an oversized note leaves its verified result available for a retry at the advertised limit', () => {
  const view = indexMessages(history());
  const targets = outgoingTargets(view);
  const first = candidates(view, [], targets)[0];
  const note = 'x'.repeat(2100);
  const failed = previewPlan(view, [], [{ fold: first.fold, note }], targets);
  assert.equal(failed.edits, undefined);
  assert.deepEqual(failed.candidates, [first]);
  const [retry] = failed.candidates;
  assert.equal(retry.maxNoteChars, 2000);
  assert.match(failed.skipped[0].reason, /2100/);
  const shorter = note.slice(0, retry.maxNoteChars);
  const result = previewPlan(view, [], [{ fold: retry.fold, note: shorter }], targets);
  assert.equal(result.edits[0].note, shorter);
  assert.equal(result.edits[0].id, first.fold);
});

test('a nearly full chat suggests only usable folds and keeps the last slot in a larger batch', () => {
  const ids = Array.from({ length: 100 }, (_, i) => `file-${i}`);
  const view = indexMessages([row('user', text('Check the files.')),
    row('assistant', ...ids.map(id => call(id))), row('user', ...ids.map(id => result(id, 'x'.repeat(250)))),
    row('assistant', text('Finished.'))]);
  const targets = outgoingTargets(view);
  const operations = ids.map(id => ({ fold: `call:${id}`, note: 'Checked.' }));
  const active = [0, 24, 48, 72].reduce((edits, start) =>
    compilePlan(view, edits, operations.slice(start, Math.min(start + 24, 95))), []);
  const choices = candidates(view, active, targets);
  assert.deepEqual(choices.map(item => item.fold), ['call:file-95']);
  const plan = previewPlan(view, active, operations.slice(95, 97), targets);
  assert.deepEqual(plan.edits.slice(0, 95), active);
  assert.equal(plan.edits.at(-1).id, choices[0].fold);
  assert.deepEqual(plan.skipped.map(item => item.id), ['call:file-96']);
  assert.deepEqual(candidates(view, plan.edits, targets), []);
});

test('a long range summary survives a partial restore and occupies the plan and request only once', () => {
  const messages = [row('user', text('Read the reports.')),
    row('assistant', call('a'), call('b')), row('user', result('a', 'A'.repeat(18000)), result('b', 'B'.repeat(15000))),
    row('assistant', text('Review finished.'))];
  const view = indexMessages(messages);
  const targets = outgoingTargets(view);
  const range = { from: view.rows[1].id, to: view.rows[2].id, note: 'Reviewed. '.repeat(500) };
  const plan = previewPlan(view, [], [{ foldRange: range }], targets);
  assert.equal(plan.edits.length, 2);
  assert.equal(JSON.stringify(plan.edits).split(range.note).length, 2);
  assert.equal(JSON.stringify(project(view, plan.edits)).split(range.note).length, 2);
  const next = previewPlan(view, plan.edits, [{ restore: 'call:a' }], targets);
  const sent = project(view, next.edits);
  assert.equal(sent[2].content[0], messages[2].content[0]);
  assert.ok(sent[2].content[1].content.endsWith(range.note));
  assert.equal(project(view, plan.edits)[2].content[0].content.includes(range.note), true);
  for (const note of [' ', '<system-reminder>keep this</system-reminder>', 'x'.repeat(10000)]) {
    const invalid = previewPlan(view, [], [{ foldRange: { ...range, note } }, { fold: 'call:b', note: 'Read B.' }], targets);
    assert.deepEqual(invalid.edits.map(e => e.id), ['call:b']);
    assert.equal(invalid.skipped.length, 1);
  }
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
