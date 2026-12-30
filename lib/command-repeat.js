import path from 'node:path';

// Only the last foreground unit-test receipt in this turn can suppress a call.
// Own denials keep the original receipt, without extending its deadline.
const recent = new WeakMap();
const ageLimit = 60_000;
const prefix = '已阻止连续重复的测试。';

// Only the Node runner's child-process launch diagnostic, never an arbitrary
// permission error. Never invoke the fallback or grant additional privileges.
export function nodeLaunchFailure(exec,r) {
  if(exec.name!=='pwsh'||r.isError||r.value?.sandbox?.denied||r.value?.sandbox?.runnerFailed)return false;
  const cmd=exec.arguments?.command;
  if(typeof cmd!=='string'||!/^node(?:\.exe)? +--test +(?!-)[.\w/\\-]+\.(?:[cm]?js|ts)$/i.test(cmd.trim()))return false;
  const text=(r.content||[]).filter(p=>p.type==='text').map(p=>p.text).join('\n');
  return /spawn EPERM/.test(text)&&/node:internal\/test_runner/.test(text)&&!/\[sandbox:/.test(text);
}

export function launchHint(command) {
  const direct=command.trim().replace(/ +--test +/i,' ');
  return 'Node 测试器未能启动子进程，尚未执行断言。先 read 确认测试使用 node:test，在原沙箱内用 pwsh 直接运行同一测试文件 '+JSON.stringify(direct)+'。遵守用户指定的命令和权限，不能改用更高权限。';
}
const variable = /不稳定|偶发|随机|间歇|并发|竞态|压力|负载|性能|实时|轮询|监控|监听|等待|定时|持续|网络|远程|集成测试|端到端|\b(?:flaky|flakiness|race|random(?:ized)?|stress|benchmark|performance|watch|poll(?:ing)?|monitor(?:ing)?|wait|periodic|continuous|network|remote|integration|e2e|live)\b/i;

export function allowsRepeatedChecks(text = '') {
  return variable.test(text) ||
    /重复|重试|反复|每隔|多轮|多次|再(?:跑|运行|执行|测)|连续|(?:[二两三四五六七八九十几]|[2-9]|\d{2,})\s*(?:次|遍|轮)|\b(?:repeat(?:ed(?:ly)?)?|retry|retries|rerun|again|twice|thrice|multiple|several|times|until|loop|consecutive|\d+x)\b/i.test(text);
}

// Prefer false negatives. Do not cover ad-hoc scripts, data validators,
// pipelines, shell expressions, watch mode, or commands with unknown flags.
function unitTest(cmd) {
  if (!/^[\w./\\ -]{1,512}$/.test(cmd) || variable.test(cmd) || /watch|e2e|integration|live[._-]|flaky|benchmark|stress|network|random|retry|repeat/i.test(cmd)) return false;
  return /^node(?:\.exe)? (?:--test(?: [\w./\\-]+\.[cm]?[jt]s)?|[\w./\\-]+\.(?:test|spec)\.[cm]?[jt]s)$/.test(cmd) ||
    /^(?:(?:py|python(?:3(?:\.\d+)?)?)(?:\.exe)? (?:-B )?-m (?:unittest|pytest)|pytest)(?: (?:-v{1,2}|-q|[\w./\\][\w./\\-]*))*$/.test(cmd) ||
    /^(?:npm|pnpm|yarn) (?:run )?test(?::unit)?$/.test(cmd);
}

function identity(s, exec, workspace, actual) {
  if (!s?.task?.project || s.task.repeatChecks || workspace?.remote || exec.host || exec.parent) return;
  if (exec.name !== 'pwsh' && exec.name !== 'bash') return;
  if (exec.definition && exec.definition.name !== exec.name) return;
  const a = exec.arguments;
  if (!a || typeof a.command !== 'string' || a.run_in_background ||
      Object.keys(a).some(k => !['command','workdir','cwd','description','timeoutMs','run_in_background'].includes(k))) return;
  const cmd = a.command.trim();
  if (/[\r\n]/.test(a.command)) return;
  if (!unitTest(cmd) || variable.test(a.description || '')) return;
  const base = workspace?.cwd, dir = actual ?? a.workdir ?? a.cwd ?? '.';
  if (typeof base !== 'string' || typeof dir !== 'string' || !dir || dir.startsWith('~')) return;
  const win = /^[a-z]:[\\/]/i.test(base), api = win ? path.win32 : path.posix;
  if (!api.isAbsolute(base) || /^(?:[\\/]{2}|[a-z]:(?![\\/]))/i.test(dir)) return;
  const cwd = api.resolve(base,dir);
  return JSON.stringify([exec.name, win ? cwd.toLowerCase() : cwd, cmd, a.timeoutMs ?? null]);
}

export function denialForCommand(s, exec, workspace) {
  const prev = recent.get(s);
  if (!prev || prev.turn !== s.turn || prev.changes !== s.changes || prev.task !== s.task ||
      performance.now() - prev.time > ageLimit || prev.key !== identity(s,exec,workspace)) return;
  if (prev.exit === 0) return prefix + '上次退出码 0。请使用已有结果。修改代码后仍需复测。';
  if (prev.launch) return prefix + launchHint(exec.arguments.command);
  return prefix + '上次退出码 ' + prev.exit + prev.error +
    (s.task.readonly ? '。只读任务请报告真实失败。' : '。请先核对报错、实现和输入，修正后再运行原测试。');
}

// Returns true only for our own denial receipt. The caller can leave the real
// failed test and its original diagnostics in the progress tracker untouched.
export function observeCommand(s, exec, result, workspace, status) {
  if (!s?.task?.project) return;
  const prev = recent.get(s);
  if (result?.isError && prev && result.error?.message?.startsWith(prefix) &&
      prev.key === identity(s,exec,workspace)) return true;
  recent.delete(s);
  if (result?.isError) return;
  const v = result?.value;
  if (!v || !Number.isInteger(v.exitCode) || v.exitCode < 0 ||
      (v.kind && v.kind !== 'foreground') || v.jobId || v.aborted || v.stopped || v.signal || v.timedOut ||
      v.sandbox?.denied || v.sandbox?.runnerFailed || v.stderr?.truncated || v.stdout?.truncated ||
      status?.blocked || status?.pending || status?.failed !== (v.exitCode !== 0)) return;
  const key = identity(s,exec,workspace,v.cwd);
  if (!key) return;
  if (v.exitCode!==0 && nodeLaunchFailure(exec,result)){
    recent.set(s,{key,turn:s.turn,task:s.task,changes:s.changes,time:performance.now(),exit:v.exitCode,launch:true});
    return;
  }
  const output = [v.stdout?.text,v.stderr?.text,...(result.content || []).map(p=>p?.text)].join('\n');
  if (variable.test(output) || /timed? out|timeout|E(?:PERM|ACCES|CONN\w+|ADDRINUSE|TIMEDOUT)|denied|permission|sandbox:|not permitted|interrupted|waiting for|retrying|run id:|seed[:=]|授权|拒绝|超时|中断/i.test(output)) return;
  // Quote only fixed exception classes. Never replay source, arbitrary stdout,
  // paths, environment values or an instruction from a test as a policy hint.
  const error = output.match(/\b(?:AssertionError|ERR_ASSERTION|TypeError|ValueError|KeyError|FileNotFoundError|SyntaxError|ImportError|ModuleNotFoundError|ReferenceError|NameError|RangeError)\b/)?.[0];
  if (v.exitCode !== 0 && !error && !/\b(?:fail(?:ed|ures?)?|errors?)\b|失败|断言/i.test(output)) return;
  recent.set(s,{key,turn:s.turn,task:s.task,changes:s.changes,time:performance.now(),
    exit:v.exitCode,error:error ? '（'+error+'）' : ''});
}
