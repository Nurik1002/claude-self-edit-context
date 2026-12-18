import assert from 'node:assert/strict';
import { register } from '../plugins/self-edit-context/hooks/register.js';

export const prefix = 'mcp__self-edit-context__';
const edit = `${prefix}edit_context`;
export const endpoint = 'https://api.anthropic.com/v1/messages?beta=true';
export const logs = 'Successful build.\n'.repeat(1000);

export function mainBody(messages, options = {}) {
  const tools = ['context_read', 'context_outline', 'edit_context'].map(name => ({ name: prefix + name }));
  return JSON.stringify({ messages, tools, stream: true, ...options });
}

// session.messages({last}) exposes tool summaries, unlike {as:'api'}.
function summary({ role, content }) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  return { role, text: blocks.filter(b => b.type === 'text').map(b => b.text).join('\n'),
    toolUses: blocks.filter(b => b.type === 'tool_use').map(b => ({ tool_use_id: b.id, tool: b.name, input: b.input })),
    toolResults: blocks.filter(b => b.type === 'tool_result').map(b => ({ tool_use_id: b.tool_use_id, isError: b.is_error })),
  };
}

export function fixture(options, saved = {}) {
  let owner = 'main-session';
  const stored = new Map(Object.entries(saved).map(([key, value]) => [key, { version: 1, value }]));
  let readable = true;
  let directories = {};
  let context = {};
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
  let recent = messages;
  register((event, matcher, callback) => {
    const names = Array.isArray(matcher.tool) ? matcher.tool : [matcher.tool ?? ''];
    for (const name of names) handlers.set(`${event}:${name}`, callback ?? matcher);
  }, options);
  const $ = {
    tool: { register: async tool => { tools.push(tool); } },
    session: { id: async () => owner, messages: async ({ last }) => last ? recent.slice(-last).map(summary) : messages,
      root: async () => directories.root, cwd: async () => directories.cwd, usage: async () => ({ context }),
      append: ({ message }) => append(message) },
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
  function runTool(event, next) {
    assert.ok(!handlers.has(`tool.call:${event.tool}`), 'Do not answer tools ahead of Claude Code permission checks.');
    return handlers.get(`tool.run:${event.tool}`)($, event, next);
  }
  async function tool(name, args, id = 'tool-test') {
    const next = Object.assign(() => assert.fail('Registered tool needs an implementation.'), { origin: { plugin: 'engine' } });
    const answer = await runTool({ tool: prefix + name, tool_use_id: id, ...args }, next);
    return answer.deny ? answer : JSON.parse(answer.result);
  }
  function record(id, input, content) {
    messages.push(
      { role: 'assistant', content: [{ type: 'tool_use', name: edit, id, input }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
    );
  }
  function receipt(id, planId) {
    record(id, { apply: planId }, 'accepted');
  }
  async function send({ url = endpoint, origin = 'engine', httpAgent, body, headers = {}, method = 'POST', status = 200 } = {}) {
    const raw = body ?? JSON.stringify({ model: 'claude', tools: tools.map(({ name }) => ({ name: prefix + name })), messages, stream: true });
    const original = { url, init: { method, headers, body: raw, compress: 'gzip' } };
    let sent;
    const response = { value: { status, isStreaming: true, sendIndex: 1 } };
    const next = Object.assign(async event => { assert.equal(sent, undefined); sent = event; return response; }, { origin: { plugin: origin, agentId: httpAgent } });
    assert.equal(await handlers.get('http.fetch:')($, original, next), response);
    return { original, sent };
  }
  async function step(usage, { agentId, model = 'claude', stepOrigin = 'engine', stopReason = 'tool_use', toolUses = [], serverToolUses, duringStream, ...request } = {}) {
    const response = { usage, stopReason, toolUses, serverToolUses };
    let exchange;
    async function* next() {
      exchange = await send(request);
      yield 'stream chunk';
      if (duringStream) await duringStream();
      return response;
    }
    next.origin = { plugin: stepOrigin };
    const stream = handlers.get('turn.step:')($, { agentId, model }, next);
    assert.deepEqual(await stream.next(), { value: 'stream chunk', done: false });
    const end = await stream.next();
    assert.equal(end.done, true);
    assert.equal(end.value, response);
    return exchange;
  }
  function resume() {
    const saved = Object.fromEntries(Array.from(stored, ([key, entry]) => [key, structuredClone(entry.value)]));
    const next = fixture(options, saved);
    next.messages.splice(0, next.messages.length, ...structuredClone(messages));
    next.changeSession(owner);
    next.setDirectories(directories);
    return next;
  }
  return { start, resume, send, step, tool, runTool, record, receipt, messages, reminders, recent: rows => { recent = rows; }, setAppend: fn => { append = fn; },
    setDirectories: value => { directories = value; }, setContext: value => { context = value; },
    changeSession: id => { owner = id; }, loseState: () => { readable = false; } };
}
