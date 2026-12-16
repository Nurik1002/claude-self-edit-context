import { expect, test } from 'claude-code/testing';

const edit = 'mcp__self-edit-context__edit_context';
const outline = 'mcp__self-edit-context__context_outline';
const read = 'mcp__self-edit-context__context_read';

test('loads the tool definitions and hides them from child agents', async ($, on) => {
  const seen: string[] = [];
  on('tool.register', ($, e) => { seen.push(e.name); return { value: undefined }; });
  on('session.start', () => ({ cwd: '/work' }));
  await $.session.start({ cwd: '/work', isInteractive: true, surface: 'terminal' });
  expect(seen).toEqual(['context_outline', 'context_read', 'edit_context']);
  for (const tool of [edit, outline, read]) {
    const result = await $.tool.offer({ tool, provider: { plugin: 'self-edit-context' }, for: 'list', agentId: 'child-1' });
    expect(result.isOffered).toBe(false);
  }
});

test('inspection uses the native session; folds need outgoing proof and restores remain available without it', async ($, on) => {
  on('session.id', () => ({ value: 'session-a' }));
  on('session.messages', () => ({ value: [
    { role: 'user', content: [{ type: 'text', text: 'Read the file.' }] },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', id: 'toolu_file', input: { file_path: 'guide.md' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_file', content: 'example '.repeat(100) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    { role: 'user', content: [{ type: 'text', text: 'What does it mean?' }] },
  ] }));
  const listed = await $.tool.run({ tool: outline, start: 0, limit: 5 });
  expect(JSON.parse(String(listed.result)).totalRows).toBe(5);
  const preview = await $.tool.run({ tool: edit, tool_use_id: 'p-native', dryRun: true,
    operations: [{ fold: 'call:toolu_file', note: 'Guide read.' }] });
  expect(JSON.parse(String(preview.result)).error).toContain('No supported main Messages API request');
  const restore = await $.tool.run({ tool: edit, tool_use_id: 'r-native', dryRun: true, operations: [{ restore: 'all' }] });
  const plan = JSON.parse(String(restore.result));
  expect(plan.plan).toBe('plan:r-native');
  const after = await $.tool.run({ tool: outline });
  expect(JSON.parse(String(after.result)).pending).toBe(plan.plan);
  const original = await $.tool.run({ tool: read, id: 'call:toolu_file', source: 'original' });
  expect(JSON.parse(String(original.result)).text).toBe('example '.repeat(100));
  const applied = await $.tool.run({ tool: edit, tool_use_id: 'a-native', apply: plan.plan });
  expect(JSON.parse(String(applied.result)).active).toEqual([]);
});
