import test from 'node:test';
import assert from 'node:assert/strict';
import {registerRouting} from '../lib/tool-routing.js';

const project = '这个小项目的测试挂了。请先复现，再自己定位原因、修好代码并复测。';
const offline = '任务范围只限当前工作目录。全程离线，不要安装软件，不要操作桌面、浏览器或其他项目。';
const win = 'mcp__windows__FileSystem', web = 'mcp__browser__browser_snapshot';
const untouched = ['read', 'pwsh', 'read_document', 'classroom_knowledge', 'photo_catalog',
  'memory_search', 'tool_help', 'web_search', 'mcp__other__FileSystem', 'mcp__windows_extra__run'];
const full = [...untouched, win, web];

function fixture(options = {}) {
  const listeners = new Map();
  const effects = [];
  const emit = (name, ...args) => listeners.get(name)?.(...args);
  const ctx = {
    on(name, fn) { listeners.set(name, fn); },
    effect(fn) { effects.push(fn()); },
    tools: {
      getAll(agent) {
        if (!agent) throw Error('unscoped registry');
        return agent.enabled.filter(n => agent.local === n || [...agent.denied].every(set => !set.has(n))).map(name => ({name}));
      },
    },
  };
  function agent(enabled = full) {
    const denied = new Set();
    return {session: {}, denied, enabled, ctx: {tools: {
      restrict({deny}) {
        const names = new Set(deny);
        denied.add(names);
        return () => denied.delete(names);
      },
    }}};
  }
  const routing = registerRouting(ctx, options);
  const visible = a => ctx.tools.getAll(a).map(tool => tool.name);
  const prompt = (a, text, turn = 1, kind = 'user') => emit('agent/inbox/claimed', {
    agent: a, message: {source: {kind}, content: [{type: 'text', text}]}, turn,
  });
  return {agent, prompt, emit, visible, routing, unload() { effects.forEach(fn => fn()); }};
}

test('project routing is scoped and preserves native tools and unrelated plugins', () => {
  const {agent, prompt, visible, routing, emit} = fixture();
  const a = agent(), b = agent();
  prompt(a, project + offline);
  assert.deepEqual(visible(a), untouched);
  assert.deepEqual(visible(b), full);
  assert.deepEqual(routing.deferred(a), ['windows', 'browser']);
  prompt(a, '打开浏览器', 1, 'tool-discipline');
  assert.deepEqual(visible(a), untouched);
  assert.match(routing.load(a, 'browser'), /下一步/);
  assert.deepEqual(visible(a), [...untouched, web]);
  assert.deepEqual(routing.deferred(a), ['windows']);
  emit('session/event', b.session, {type: 'turn/end', data: {turn: 1}});
  emit('session/event', a.session, {type: 'turn/end', data: {turn: 0}});
  assert.equal(a.denied.size, 1);
  emit('session/event', a.session, {type: 'turn/end', data: {turn: 1, reason: {kind: 'aborted'}}});
  assert.deepEqual(visible(a), full);
  assert.deepEqual(routing.deferred(a), []);
});

test('direct browser, desktop, mixed and unrestricted requests select the intended groups', () => {
  const {agent, prompt, routing, visible} = fixture();
  const a = agent();
  for (const [text, groups] of [
    ['请打开 Chrome 访问网页', ['windows']],
    ['打开桌面的记事本', ['browser']],
    [project + '使用浏览器验证页面，不要操作桌面。', ['windows']],
    [project + '打开桌面应用验证；不要打开浏览器。', ['browser']],
    [project + '使用浏览器和 Windows MCP。', []],
    [project + '全部工具都保留。', []],
    [project + '在完整的工具环境下再测试一遍。', []],
    [project + '请不要过滤任何工具。', []],
    [project + ' Use all tools.', []],
    [project + ' Do not operate the desktop, browser or other projects.', ['windows', 'browser']],
    ['帮我把这个项目修到符合 README 的要求。跑一下测试，自己查报错并修复。' + offline, ['windows', 'browser']],
    ['帮我运行这个项目里的数据校验，告诉我这批数据通不通过。只检查，不能修改或创建任何文件。' + offline, ['windows', 'browser']],
    ['介绍一下浏览器的区别', []],
    ['你好', []],
  ]) {
    prompt(a, text);
    assert.deepEqual(routing.deferred(a), groups, text);
  }
  assert.deepEqual(visible(a), full);
});

test('loading cannot expose absent, hidden, disconnected or other agents’ tools', () => {
  const {agent, prompt, visible, routing} = fixture();
  const a = agent([...untouched, win]), b = agent(['run_code']);
  prompt(a, project);
  prompt(b, project);
  assert.deepEqual(routing.deferred(a), ['windows']);
  assert.deepEqual(routing.deferred(b), []);
  assert.doesNotMatch(routing.load(a, 'browser'), /browser_snapshot/);
  assert.doesNotMatch(routing.load(b, 'windows'), /FileSystem/);
  routing.load(a, '__proto__');
  assert.deepEqual(visible(a), untouched);
  const other = a.ctx.tools.restrict({deny: [win]});
  assert.match(routing.load(a, 'windows'), /仍不可用/);
  assert.deepEqual(visible(a), untouched);
  other();
  assert.deepEqual(visible(a), [...untouched, win]);
  assert.deepEqual(visible(b), ['run_code']);
});

test('agent disposal, mid-turn user requests and plugin unload lift only our own masks', () => {
  const {agent, prompt, visible, routing, emit, unload} = fixture();
  const a = agent(), b = agent();
  b.ctx.tools.restrict({deny: [win]});
  prompt(a, project);
  prompt(b, project);
  prompt(a, '打开桌面和浏览器');
  assert.deepEqual(visible(a), full);
  prompt(a, project);
  emit('agent/disposed', {agent: a});
  assert.deepEqual(visible(a), full);
  assert.deepEqual(visible(b), untouched);
  assert.deepEqual(routing.deferred(b), ['browser']);
  unload();
  assert.deepEqual(visible(b), [...untouched, web]);
  assert.deepEqual(routing.deferred(b), []);
});

test('disabled, old, incompatible and partially unavailable scopes leave host selection intact', () => {
  const off = fixture({onDemandTools: false}), first = off.agent();
  off.prompt(first, project);
  assert.deepEqual(off.visible(first), full);
  assert.deepEqual(registerRouting({tools: {schemas() { return []; }}}).deferred(first), []);
  const {agent, prompt, visible, routing} = fixture();
  const a = agent(), b = agent(), c = agent();
  delete a.ctx.tools.restrict;
  b.local = web;
  const restrict = c.ctx.tools.restrict;
  c.ctx.tools.restrict = input => {
    if (input.deny.includes(web)) throw Error('reload in progress');
    return restrict(input);
  };
  prompt(a, project);
  prompt(b, project);
  prompt(c, project);
  assert.deepEqual(visible(a), full);
  assert.deepEqual(routing.deferred(b), ['windows']);
  assert.deepEqual(visible(b), [...untouched, web]);
  assert.deepEqual(visible(c), full);
});
