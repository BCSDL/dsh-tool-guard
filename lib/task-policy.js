import path from 'node:path';
import {realpathSync, lstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {allowsRepeatedChecks,denialForCommand} from './command-repeat.js';

export function taskIntent(text = '') {
  const readonly = /只(?:读|检查|分析|排查|评估|看|诊断)|先(?:别|不)(?:改|修|动)|(?:不要|禁止|不能|不用|无需|不允许)(?:做任何)?(?:修改|创建|修复|改动|写入)|\b(?:read.only|diagnose only|do not (?:edit|modify|change|fix))\b/i.test(text);
  const more = /^\s*(?:请|帮我|好[，, ]*)?(?:继续|接着|恢复(?:上次|任务)|continue\b|resume\b|go on\b)/i.test(text);
  const code = /项目|代码|源码|仓库|单测|测试|编译|构建|复测|调试|数据校验|程序|脚本|报错|函数|实现文件|README|\b(?:code|repo|project|bug|stack trace|compile|debug|build|tests?|unittest|pytest|npm|python|node|cargo|git)\b|\.(?:[cm]?[jt]sx?|py|cpp|cs|rs|java|go|rb|sh|ps1)\b/i.test(text);
  const strict = /(?:仅限|只限|限制在|仅在|不要离开|只在|限定在).{0,12}(?:工作区|项目|工作目录|当前目录|本目录)|(?:only|stay|remain|confined) (?:in |within )?(?:the |this )?(?:current )?(?:workspace|project|working directory)/i.test(text);
  const project = code || strict || more;
  const advice = /怎么(?:做|改|修)|如何|请教|解释一下|只(?:需|要)?(?:给|说).{0,8}(?:建议|方案)|\b(?:how (?:can|do|to)|explain|what is)\b/i.test(text) && !/请(?:直接|实际)|帮我(?:改|修|跑|执行)|动手/i.test(text);
  const repair = project && !readonly && !advice && /修[复好正到]|改[好对]|修(?:一下)?(?:代码|这个|好)|排错并|解决.{0,10}(?:错误|问题|报错)|\b(?:fix|repair|resolve|debug)\b/i.test(text);
  const verify = project && !advice && !/(?:不要|无需|禁止|先别|不用|不必|不能)(?:运行|执行|跑|测试|复测)|do not (?:run|execute)/i.test(text)
    && (repair || /复测|重测|复现|跑.{0,9}测试|运行|执行|验证.{0,5}(?:测试|代码)|\b(?:run|retest|reproduce|execute|verify|rerun)\b/i.test(text));
  return {project,repair,verify,strict,readonly,more,repeatChecks:allowsRepeatedChecks(text),
    protectTests:/只改实现|(?:不要|不改|不能修改|不修改|保留).{0,12}(?:测试|样例)|(?:do not (?:change|modify)|preserve).{0,15}(?:test|fixture)/i.test(text),
    noDesktop:/全程离线.{0,35}桌面|(?:不要|禁止|不能).{0,12}(?:操作桌面|使用桌面|控制电脑)|no desktop/i.test(text),
    noBrowser:/(?:不要|禁止|不能).{0,20}浏览器|no browser/i.test(text)};
}

export const shellTool = name => /^(pwsh|bash|terminal|exec_command|shell|mcp__windows__PowerShell)$/i.test(name);
const fileTool = /^(write|edit|write_file|edit_file|apply_patch|str_replace_editor|read|read_image|read_file|read_document|glob|grep|ls|list|list_directory)$/;
export const writes = (name,args={}) => /^(write|edit|write_file|edit_file|apply_patch|str_replace_editor)$/.test(name) && !/^(view|read)$/.test(args.command);
const shellWrite = /(?:^|[\s;|&])(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|rm|del|mv|cp|mkdir|tee|touch|apply_patch|sed\s+-i)\b|WriteAll(?:Bytes|Text|Lines)|write_(?:text|bytes)|writeFile|(?:^|[^0-9>])>>?\s*[^>&\s]/i;
export const shellMayWrite = args => shellWrite.test(args.command||'');
const digest = value => createHash('sha256').update(value).digest('hex');
const api = cwd => path.win32.isAbsolute(cwd) && /^[A-Za-z]:|^\\\\/.test(cwd) ? path.win32 : path.posix;
export function fileKey(cwd, input) {
  if (typeof input !== 'string' || !input) return '';
  const p = api(cwd), full = p.resolve(cwd, input);
  return p===path.win32 ? full.toLowerCase() : full;
}

function inRoot(root, full) {
  const p=api(root), rel=p.relative(root,full);
  return rel!=='..' && !rel.startsWith('..'+p.sep) && !p.isAbsolute(rel);
}
// Resolve existing ancestors as well as the final filename. Never probe a remote host locally.
function inside({cwd,remote}, value) {
  if (typeof value!=='string' || !value.trim()) return true;
  if (/^(?:~[\\/]|[a-z]:(?![\\/])|\\\\[.?]\\)/i.test(value)) return false;
  const full=fileKey(cwd,value), root=fileKey(cwd,'.');
  if (!inRoot(root,full)) return false;
  if (remote || api(cwd)!==path) return true;
  let cursor=full;
  try {
    const realRoot=realpathSync.native(root);
    while (true) {
      try { lstatSync(cursor); break; }
      catch(e) {
        if(e.code!=='ENOENT' || path.dirname(cursor)===cursor) return false;
        cursor=path.dirname(cursor);
      }
    }
    return inRoot(realRoot,realpathSync.native(cursor));
  } catch { return false; }
}

function targets(name,args) {
  if(name==='apply_patch')return [...String(args.input||'').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(m=>m[1].trim());
  if(shellTool(name))return [args.workdir,args.cwd];
  return [args.file_path,args.path,args.directory,args.destination,args.cwd].filter(Boolean);
}

function signature(name,args) {
  const stable=(v)=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'
    ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
  const {description,justification,sandbox_permissions,...body}=args;
  return digest(name+JSON.stringify(stable(body)));
}

export function denyCall(state,exec,workspace) {
  const name=exec.name, a=exec.arguments||{}, task=state?.task;
  const windowsFS=/^mcp__windows__FileSystem$/i.test(name);
  if(windowsFS && [a.path||'.',a.destination].filter(Boolean).some(s=>typeof s!=='string'||! /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(s))) {
    return 'Windows FileSystem 的相对路径指向桌面，已阻止。当前项目请用 glob({pattern:"**/*"}) 或 read({file_path:"文件名"})，桌面操作需明确绝对路径。';
  }
  if(!task?.project)return;
  if (task.noDesktop && /^mcp__windows__/i.test(name) || task.noBrowser && /^mcp__browser__/i.test(name))
    return '用户限制了本次操作范围。请使用当前项目原生工具。';
  if (windowsFS || /^mcp__windows__PowerShell$/i.test(name)) {
    if(task.strict || workspace.remote) return '限定项目请使用原生 glob、read、edit、pwsh。Windows MCP 不跟随当前项目目录。';
  }
  if(!fileTool.test(name)&&!shellTool(name)&&!windowsFS)return;
  const mutate=writes(name,a) || (windowsFS&&!/^(read|list|search|info|exists)$/i.test(a.mode)) || (shellTool(name)&&shellMayWrite(a));
  if(task.readonly && mutate)return '本次仅允许检查，不得修改文件。请报告真实结果和缺少的输入。';
  if (task.strict || mutate || shellTool(name)) {
    if (task.strict && shellTool(name) && /(?:^|[;\n&|])\s*(?:cd|sl|pushd|set-location|push-location)\b/i.test(a.command||''))return '限定目录时请用 workdir 指定项目内路径，不要在命令中切换目录。';
    for (const f of targets(name,a)) {
      if (!inside(workspace,f))return '该目标超出当前工作区或无法确认路径。请核实项目目录，改用项目内路径。';
      if (mutate && task.protectTests && /(?:^|[\\/])(?:tests?|__tests__|fixtures?|samples?|test_[^\\/]*)(?:[\\/]|$)|\.(?:spec|test)\.|\.(?:csv|tsv)$/i.test(f||''))return '用户要求保留测试或样例，请只修改实现。';
    }
    if(task.strict&&name==='glob'&&/(?:^|[\\/])\.\.(?:[\\/]|$)|^(?:[a-z]:|[\\/])/i.test(a.pattern||''))return '请使用当前项目内的相对 glob 模式。';
  }
  if(/^(?:write|edit|apply_patch|pwsh|bash|read|read_image|str_replace_editor)$/.test(name)&&a.justification&&!a.sandbox_permissions)
    return '参数不匹配。普通调用删除 justification，不要增加 sandbox_permissions 或改变权限。';
  if(writes(name,a) && state.lastWrite===signature(name,a))return '相同修改已成功执行，已阻止重复提交。请 read 核实当前文件，再按任务要求验证。';
  if (/^(?:glob|read|grep|ls|list|read_file)$/.test(name)&&state.repeats>=2&&state.lastRead===signature(name,a))
    return '相同参数已经连续成功读取两次。请使用已有内容继续，或更改读取范围。';
  return denialForCommand(state,exec,workspace);
}
export function recordRepeat(state,{name,arguments:a={}}) {
  if(writes(name,a))state.lastWrite=signature(name,a);
  else if(shellTool(name)&&shellMayWrite(a))state.lastWrite=null;
  if(/^(?:glob|read|grep|ls|list|read_file)$/.test(name)) {
    const id=signature(name,a);
    state.repeats=state.lastRead===id ? state.repeats+1 : 1;
    state.lastRead=id;
  } else {state.lastRead=null;state.repeats=0;}
}
export function changedPaths(name,a,value) {
  if(name==='apply_patch' && Array.isArray(value?.operations)){
    return value.operations.flatMap(op=>op.changes?.length ? op.changes.filter(c=>c.after!==null&&c.after!==c.before).map(c=>c.path)
      : op.status==='completed'&&op.kind!=='delete'?[op.destination||op.path]:[]);
  }
  if(value?.path)return [value.path];
  return targets(name,a).filter(Boolean);
}
