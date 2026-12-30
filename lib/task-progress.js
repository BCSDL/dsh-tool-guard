import {taskIntent, fileKey, shellTool, shellMayWrite, changedPaths, writes, recordRepeat} from './task-policy.js';
import {observeCommand, nodeLaunchFailure as launchProblem, launchHint} from './command-repeat.js';
export {launchProblem};

const textOf=m=>(m?.content||[]).filter(p=>p?.type==='text').map(p=>p.text).join('\n');
const testCommand=/(?:^|[\s./\\_-])(?:unit(?:test)?s?|pytest|test[s]?|spec|ctest|jest|vitest|mocha|phpunit|rspec|check|validate|verify|selftest|lint|build)(?:$|[\s./\\:_-])|(?:^|\s)(?:javac|msbuild|tsc|mvn|gradlew?)(?:\s|$)/i;
const infoCommand=/^(?:ls|dir|pwd|cd|git\s+(?:diff|show|log|status)|echo|type|cat|rg|find|grep|Get-\S+|Select-\S+|Write-\S+|where(?:\.exe)?|which|\S+\s+(?:--version|-v|-V|--help))(\s|$)/i;
const pendingLanguage=/(?:我将|接下来(?:会|要|将)|准备(?:修改|修复)|下一步(?:是|我)|I(?:'ll| will) (?:start|now|begin|fix|update))/i;
const hasBlocker=/无法|不能|失败|被拒|缺少|缺失|找不到|不存在|未能|未通过|尚未|需要提供|unable|missing|cannot|could not|not found|denied|blocked|unavailable|failed/i;
const negativePass=/(?:未能|无法|不能|尚未|没有|并未|没能|未|不)(?:全部|正常|成功|完全)?通过|是否通过/g;
const successClaim=/(?:均|全部|已|测试|校验|复测|验证).{0,5}(?<![不未没])通过|已(?:经)?修(?:复|好)|修复成功|all (?:\d+ )?tests (?:pass|succeed)|successfully (?:fixed|repaired)/i;

export function outcome(name,r) {
  const v=r.value, text=textOf(r);
  if(r.isError)return {failed:true,reason:'工具拒绝或报错'};
  if(name==='apply_patch' && (v?.cancelled||v?.operations?.some(op=>op.status!=='completed')))return {failed:true,reason:'补丁未完整提交'};
  if(!shellTool(name))return {failed:false};
  if(v?.kind==='background'||v?.jobId||v?.kind==='detached')return {failed:true,reason:'后台作业尚无前台结果',pending:true};
  if(v?.sandbox?.denied || v?.sandbox?.runnerFailed)return {failed:true,reason:'沙箱拒绝或执行器失败',blocked:true};
  if(v?.timedOut || v?.aborted || v?.signal || v?.stopped)return {failed:true,reason:v.timedOut?'超时':'中断'};
  if(v && typeof v==='object' && Object.hasOwn(v,'exitCode'))return {failed:v.exitCode!==0,reason:'退出码 '+String(v.exitCode)};
  // The host's persisted transcript omits value; legacy shells display failure markers at the end.
  const marker=text.match(/^\[(exit code:\s*(?!0\])-?\d+|timed out[^\]]*|killed by signal[^\]]*|stopped:[^\]]*|sandbox:[^\]]*)\]\s*$/im);
  if(marker)return {failed:true,reason:marker[1].slice(0,80)};
  if(!text.trim() || /\[(?:still running|running in background|job id)/i.test(text))return {failed:true,reason:'缺少命令完成状态',pending:true};
  return {failed:false,reason:'未见错误标记'};
}

export function initProgress(s,task,workspace) {
  Object.assign(s,{task,workspace,pending:0,changes:0,checks:new Map(),suites:new Map(),problem:null,ran:false,passed:false,
    repeatedFailures:0,lastWrite:null,lastRead:null,repeats:0});
  return s;
}

function commandInfo(exec,result,cwd) {
  const a=exec.arguments||{}, cmd=String(a.command||a.cmd||'').trim();
  if(!cmd||infoCommand.test(cmd)||shellMayWrite(a))return;
  const dir=fileKey(cwd,result.value?.cwd||a.workdir||a.cwd||'.');
  // Deliberately conservative: never treat a pipeline, a version check or another test file as the original run.
  const simple=!/[;\n|&]/.test(cmd);
  const label=cmd.replace(/^&\s+/,'').replace(/(?:^|\s)\.[\\/](?=\S)/g,' ').trim();
  const key=JSON.stringify([dir,label]);
  return {key,label,dir,suite:simple&&testCommand.test(label),simple};
}

function trackCheck(s,exec,r,o,w) {
  const check=commandInfo(exec,r,w.cwd);
  if(!check || r.isError)return;
  s.ran=true;
  if(!s.task.verify&&!s.task.repair)return;
  if(o.failed&&launchProblem(exec,r)){
    s.passed=false;
    s.launchFailure={dir:check.dir,label:check.label};
    return;
  }
  const {key,label,suite,simple}=check;
  if(!simple || (!suite && s.task.repair))return;
  if(suite)s.suites.set(key,label);
  if(o.failed){
    s.passed=false;
    s.checks.set(key,{label,reason:o.reason});
  } else {
    s.checks.delete(key);
    if(s.launchFailure?.dir===check.dir && s.launchFailure.label.replace(/\s+--test\s+/,' ')===label.replace(/\s+--test(?:\s+--test-isolation=none)?\s+/,' '))s.launchFailure=null;
    s.passed=true;
  }
}

// No tool is ever invoked from a receipt, a checkpoint or a model answer.
export function progress(s,exec,r,w,out=outcome(exec.name,r)) {
  if(observeCommand(s,exec,r,w,out))return;
  const {name,arguments:a={}}=exec;
  const partial=name==='apply_patch' && r.value?.operations?.some(op=>op.changes?.length);
  if(shellTool(name))trackCheck(s,exec,r,out,w);
  if(out.failed) {
    const blocked=out.blocked||/denied|not allowed|rejected|禁止|拒绝|sandbox: file access denied/i.test(r.error?.message||textOf(r).slice(-350));
    const id=name+':'+out.reason;
    s.repeatedFailures=s.problem?.id===id?s.repeatedFailures+1:1;
    s.problem={id,reason:out.reason,blocked,pending:out.pending};
    if(!partial)return;
  }
  if(!out.failed)recordRepeat(s,exec);
  if(name==='todo_write'&&Array.isArray(a.todos))s.pending=a.todos.filter(t=>t?.status!=='completed'&&t?.status!=='cancelled').length;
  if(writes(name,a) || (shellTool(name)&&shellMayWrite(a))){
    if(typeof r.value?.after==='string'&&r.value.before===r.value.after)return;
    const paths=writes(name,a)?changedPaths(name,a,r.value):[];
    s.changes++;
    s.passed=false;
    for(const [key,label] of s.suites)if(!s.checks.has(key))s.checks.set(key,{label,reason:'最后一次修改后尚未复测'});
    if(!paths.length&&!(name==='apply_patch'&&r.value?.operations?.every(op=>op.kind==='delete')))s.dirty.add('(check edited paths)');
    for(const p of paths)if(typeof p==='string')s.dirty.add(fileKey(w.cwd,p));
  }
  if(/^(read|read_document|read_file|read_image)$/.test(name)||name==='str_replace_editor'&&a.command==='view'){
    if(!r.content?.length)return;
    const p=r.value?.path||a.file_path||a.path;
    if(p){s.dirty.delete(fileKey(w.cwd,p));s.dirty.delete('(check edited paths)');}
  }
}

export function canReportBlocker(s,answer) {
  if(!s.task?.project||!s.problem||successClaim.test(answer.replace(negativePass,''))||pendingLanguage.test(answer)||!hasBlocker.test(answer))return false;
  if(s.localGemma&&!s.workspace?.remote&&s.passed&&s.dirty?.size)return false;
  return !s.task.repair||s.problem.blocked||s.problem.pending||s.repeatedFailures>=3||s.retries>=2;
}

// Do not spend the rest of the evidence budget repeating the same instruction
// to a local Gemma that has already acknowledged a real launch failure.
export function repeatedBlocker(s,answer,missing) {
  if (!s.localGemma || !s.task?.project || !s.problem || s.workspace?.remote || s.longOutput) return false;
  const last=s.lastCorrection;
  s.lastCorrection={missing,successes:s.successes,changes:s.changes};
  return !!last && last.missing===missing && last.successes===s.successes &&
    last.changes===s.changes && hasBlocker.test(answer) &&
    !successClaim.test(answer.replace(negativePass,'')) && !pendingLanguage.test(answer);
}

export function progressProblem(s,answer='') {
  const t=s.task;
  if(!t?.project)return '';
  const pending=s.pending?' 仍有 '+s.pending+' 个未完成待办。':'';
  if(t.verify && !s.ran)return '尚未实际执行项目测试或校验。查看 README，用 pwsh 运行项目规定的命令。'+pending;
  if(s.launchFailure)return launchHint(s.launchFailure.label);
  if(t.repair&&!s.changes && (!s.passed || s.checks.size || pendingLanguage.test(answer)))return '尚未修复。请读取失败的测试、实现及真实输入，直接修改实现并回读。'+(t.verify?'用 pwsh 复测。':'遵守用户的运行限制。')+'不要停在计划。'+pending;
  if(s.checks.size){
    const {label,reason}=s.checks.values().next().value;
    const summary='上次校验仍未解决（'+reason+'）。原命令 '+JSON.stringify(label.slice(0,180))+'。';
    if(t.readonly)return summary+'仅报告实际阻碍，勿重复执行、修改或虚构数据。';
    return summary+(reason==='最后一次修改后尚未复测'?'请在相同目录复跑原命令。':'先核对报错、实现和真实输入，修正后再在相同目录复测。');
  }
  if(t.verify&&!s.passed)return '缺少最后一次修改后成功完成的校验。请使用 pwsh 单独执行原测试，不要拼接其他命令。';
  if(t.repair&&s.pending && pendingLanguage.test(answer))return '待办仍未完成，请继续并根据测试结果核实进度。';
  if(t.repair&&!s.changes&&successClaim.test(answer)&&/已(?:经)?修|修复成功|successfully fixed/i.test(answer))return '本轮没有实际改动。若测试本就通过，请准确说明未复现或未修改。';
  return '';
}

export function instructions(s) {
  if(!s.task.project)return '';
  const parts=['当前项目工具顺序：glob({pattern:"**/*"}) → read({file_path:"README.md"}) → pwsh({description:"复现",command:"项目规定的命令"})。普通调用省略 justification 和 sandbox_permissions。项目路径用原生工具，Windows FileSystem 的相对目录指向桌面。'];
  if(s.task.readonly)parts.push('只检查。输入缺失时报告真实错误并停止，不要创建数据。');
  if(!s.task.verify)parts[0]='使用原生 glob 和 read 核对项目。普通调用省略 justification 和 sandbox_permissions。遵守用户指定的操作范围。';
  if(s.task.repair)parts.push('先看真实测试、实现和数据样例。以规格为准，核对边界条件、精度、输入是否被意外修改。用 edit 或 write 实际修改，再 read 回读。'+(s.task.verify?'pwsh 重跑原测试。若仍失败就按报错继续。':'')+'不能只写计划或待办。');
  if(s.task.verify && process.platform==='win32')parts.push('在 Windows 使用 pwsh。测试脚本不熟悉就先 read 查看测试文件。按用户指定命令执行，遇到实际启动错误再处理。');
  if(s.task.protectTests)parts.push('保留原有测试和样例。');
  if(s.task.verify&&!s.task.repeatChecks)parts.push('每步直接调用一个必要工具。相同单测已有结果时不要原样连跑。失败先读相关文件，按错误做小步修改或说明阻碍。无需反复叙述计划。');
  if(s.resumed)parts.push('已从本会话恢复上次进度。'+JSON.stringify({changes:s.changes,unread:s.dirty.size,failedChecks:s.checks.size,todos:s.pending,lastFailure:s.problem?.reason})+'。先核对当前文件和失败步骤，历史记录不代表本轮通过，不自动重放命令。');
  parts.push('只使用本轮可用且经授权的工具，遇到权限或环境阻碍如实说明。用中文报告改动、命令和实际结果。');
  return parts.join('\n');
}

// Derive a checkpoint only for an explicit continuation from the current session.
// The host already persists calls/results. Do not create a second copy of user data.
export function resume(s,events) {
  if(!s.task.more||!events?.length)return;
  const chunks=[];
  for(let i=events.length-1;i>=0&&chunks.length<1500;i--){
    const e=events[i];
    if(e.type==='workspace-root/change')return;
    if(e.type==='user/message') {
      const msg=e.data.message||e.data;
      if(msg.source?.kind!=='user')continue;
      const t=taskIntent(textOf(msg));
      if(t.more&&!t.repair&&!t.readonly)continue;
      if(!t.project||(!t.repair&&!t.verify))return;
      if(s.task.readonly||s.task.repair||s.task.verify)return;
      s.task={...t,more:true};
      s.resumed=true;
      break;
    }
    if(e.type==='tool/call'||e.type==='tool/result')chunks.push(e);
  }
  if(!s.resumed)return;
  const calls=new Map();
  for(const {type,data:d} of chunks.reverse()){
    if(type==='tool/call'){
      try { calls.set(d.callId,{name:d.name,arguments:JSON.parse(d.arguments)||{}}); } catch {}
    } else {
      const m=d.message,exec=calls.get(m?.toolCallId);
      if(!exec||!m)continue;
      progress(s,exec,m,s.workspace);
      calls.delete(m.toolCallId);
    }
  }
  s.passed=false;s.lastWrite=null;s.lastRead=null;s.repeats=0;
}
