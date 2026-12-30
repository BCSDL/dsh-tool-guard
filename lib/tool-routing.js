import {taskIntent} from './task-policy.js';

// These are the two configured MCP namespaces, not a list of permitted tools.
// Never enumerate an unscoped registry or replace another plugin's tool policy.
const groups = ['windows', 'browser'];
const inGroup = (tool, group) => tool.name.startsWith('mcp__' + group + '__');
const allTools = /(?:全部|所有|完整|全量|全套|全开)(?:的)?\s*(?:MCP\s*)?工具|全工具(?:集|环境|模式)|工具(?:全部|全部都|全)开|\b(?:all|full|both)\s+(?:the\s+)?(?:mcp\s+)?tool(?:s|set)?\b/i;
const noFiltering = /(?:不要|不需|无需|别)(?:关闭|禁用|隐藏|限制|精简|过滤)(?:任何|任一)?工具|\b(?:do not|don't|never)\s+(?:disable|filter|hide|restrict)\s+(?:any\s+)?tools?\b/i;
const browser = /浏览器|网页|网站|标签页|网址|https?:\/\/|mcp__browser__|\b(?:browser|chrome|chromium|playwright|selenium|puppeteer|website|webpage|msedge)\b/i;
const desktop = /桌面|操作电脑|电脑操作|操控电脑|控制电脑|鼠标|键盘|资源管理器|任务管理器|记事本|应用窗口|系统设置|屏幕截图|截屏|mcp__windows__|windows[\s_-]*(?:mcp|工具)|mcp[\s_-]*windows|\b(?:desktop|notepad|task manager|file explorer|computer use|control my computer)\b/i;
const action = /打开|启动|使用|调用|访问|浏览(?!器)|点击|操作|操控|控制|读取|获取|查看|切换|截屏|截图|输入|抓取|导航|自动化|mcp__|\b(?:open|start|navigate|go to|visit|launch|click|control|use|read|inspect|capture|browse|automate)\b/i;

function deferFor(text) {
  // A project prompt often ends with "不要操作桌面、浏览器或其他项目".
  // Negated mentions are not a request to load that group. This is routing
  // only; host permissions and the execution guard remain authoritative.
  const positive = text
    .replace(/(?:不要|不用|无需|不必|不得|禁止|不允许|不能)[^，。！？；,;!?\n]*/g, ' ')
    .replace(/\b(?:do not|don't|must not|never|without|avoid|no)\b[^.;!?\n]*?(?=\b(?:but|then)\b|[.;!?\n]|$)/gi, ' ');
  if (allTools.test(positive) || noFiltering.test(text)) return [];
  const needsBrowser = browser.test(positive);
  const needsWindows = desktop.test(positive) || (needsBrowser && /windows/i.test(positive));
  if (needsBrowser && needsWindows) return [];
  if (!taskIntent(text).project && !((needsBrowser || needsWindows) && action.test(positive))) return [];
  return groups.filter(group => group === 'browser' ? !needsBrowser : !needsWindows);
}

/** Temporarily simplify one agent's declarations. No MCP process is stopped. */
export function registerRouting(ctx, config = {}) {
  const active = new Map();
  function release(agent, group) {
    const state = active.get(agent);
    const lift = state?.masks.get(group);
    if (!lift) return;
    state.masks.delete(group);
    if (!state.masks.size) active.delete(agent);
    // DSH removes the restriction before notifying tools/change listeners.
    // A failing listener must not prevent cleanup of the other group.
    try { lift(); } catch { ctx.logger?.warn?.('tool-guard: failed to notify tool restoration'); }
  }
  function clear(agent) {
    for (const group of groups) release(agent, group);
  }

  const api = {
    deferred(agent) { return [...(active.get(agent)?.masks.keys() ?? [])]; },
    load(agent, group) {
      if (!agent || !groups.includes(group) || !active.get(agent)?.masks.has(group)) {
        return '当前没有这个可按需恢复的工具组。请查看本轮实际可用工具。';
      }
      release(agent, group);
      // A different restriction or a disconnect may now hide this group.
      // Check again through the agent's own root, never the global catalog.
      try {
        if (ctx.tools.getAll(agent).some(tool => inGroup(tool, group))) {
          return group + ' 工具组已恢复。下一步仅按实际工具清单和原有权限使用。';
        }
      } catch { /* No visible root during a host refresh. */ }
      return '已撤销本轮的临时过滤，当前预设下该组仍不可用。';
    },
  };
  if (config.onDemandTools === false || typeof ctx.tools?.getAll !== 'function') return api;

  // DSH 0.4 takes its ToolStep snapshot *before* agent/pre-step. The claimed
  // event is synchronous and arrives immediately before that snapshot.
  ctx.on('agent/inbox/claimed', ({agent, message, turn}) => {
    if (!agent || message?.source?.kind !== 'user') return;
    clear(agent);
    try {
      if (typeof agent.ctx?.tools?.restrict !== 'function') return;
      const text = message.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
      const defer = deferFor(text);
      if (!defer.length) return;
      const visible = ctx.tools.getAll(agent);
      const state = {turn, masks: new Map()};
      for (const group of defer) {
        const deny = visible.filter(tool => inGroup(tool, group)).map(tool => tool.name);
        if (!deny.length) continue;
        const lift = agent.ctx.tools.restrict({deny});
        state.masks.set(group, lift);
        active.set(agent, state);
        // Agent-local definitions are exempt from inherited restrictions.
        // Do not advertise them as deferred if the root still offers them.
        if (ctx.tools.getAll(agent).some(tool => inGroup(tool, group))) release(agent, group);
      }
    } catch {
      clear(agent);
      ctx.logger?.warn?.('tool-guard: scoped tool routing unavailable; leaving host tool selection unchanged');
    }
  });
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    for (const [agent, state] of active) {
      if (agent.session === session && state.turn === event.data.turn) clear(agent);
    }
  });
  ctx.on('agent/disposed', ({agent}) => clear(agent));
  ctx.effect(() => () => {
    for (const agent of active.keys()) clear(agent);
  }, 'tool-guard scoped MCP groups');
  return api;
}
