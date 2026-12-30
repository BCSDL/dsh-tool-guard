import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {taskIntent,denyCall} from '../lib/task-policy.js';
import {progress,initProgress,outcome,canReportBlocker,repeatedBlocker,progressProblem,resume,instructions} from '../lib/task-progress.js';
import {applyToolDiscipline} from '../lib/tool-discipline.js';

const work={cwd:process.cwd(),remote:false};
const request='请在项目中修复代码，复测。只改实现，范围只限当前工作目录。';
const setup=(text=request)=>initProgress({dirty:new Set(),retries:0},taskIntent(text),work);
const receipt=(value={},text='result')=>({isError:false,value,content:[{type:'text',text}]});
const call=(name,a)=>({name,arguments:a});
const cmd='python -B -m unittest -v';
const run=(s,exitCode,command=cmd,extra={})=>progress(s,call('pwsh',{command}),receipt({exitCode,...extra}),work);
const edit=(s,name='main.py')=>progress(s,call('write',{file_path:name,content:'fixed'}),receipt({before:'broken',after:'fixed'}),work);
const read=(s,name='main.py')=>progress(s,call('read',{file_path:name}),receipt(),work);

test('negative reports and questions about pass status are not claims of success',()=>{
 const s=setup('运行项目数据校验，只检查，不要创建数据。');
 run(s,1,'node validate.cjs');
 for (const text of ['校验未能通过，缺少名单。','无法判断测试是否通过。','测试没有全部通过，缺少输入。','校验无法通过。'])
  assert.equal(canReportBlocker(s,text),true,text);
 for (const text of ['全部测试通过。','缺少名单但校验已通过。','测试未能通过。现在全部测试通过。'])
  assert.equal(canReportBlocker(s,text),false,text);
});
test('local Gemma avoids re-asking for unchanged blockers without suppressing progress or success checks',()=>{
 const s=setup(),msg='无法运行，权限被拒。',reason='请核对启动条件。';
 run(s,1);s.localGemma=true;s.successes=0;
 assert.equal(repeatedBlocker(s,msg,reason),false);
 assert.equal(repeatedBlocker(s,msg,reason),true);
 assert.equal(repeatedBlocker(s,msg+'测试已通过。',reason),false);
 s.successes++;assert.equal(repeatedBlocker(s,msg,reason),false);
 assert.equal(repeatedBlocker(s,msg,'另外的阻碍'),false);
 s.localGemma=false;assert.equal(repeatedBlocker(s,msg,'另外的阻碍'),false);
 s.localGemma=true;s.retries=2;
 edit(s);run(s,0);
 assert.equal(canReportBlocker(s,'先前失败，目前运行结果为 OK。'),false);
});
test('structured values take precedence over stdout, pending is not success',()=>{
 for(const v of [{exitCode:1},{exitCode:null},{exitCode:0,timedOut:true},{exitCode:0,signal:'INT'},{exitCode:0,aborted:true},{exitCode:0,sandbox:{denied:true}},{kind:'background',jobId:'abc'}])
  assert.ok(outcome('pwsh',receipt(v,'passed')).failed);
 assert.equal(outcome('pwsh',receipt({exitCode:0},'[exit code: 1]')).failed,false);
 assert.ok(outcome('pwsh',receipt(null,'[exit code: 1]')).failed);
 assert.ok(outcome('bash',receipt(null,'[timed out after 100ms]')).failed);
 assert.equal(outcome('read',receipt(null,'[exit code: 1]')).failed,false);
});
test('scopes and advice do not invent an edit requirement',()=>{
 assert.equal(taskIntent('如何修复项目代码？').repair,false);
 assert.equal(taskIntent('只检查这个项目，禁止修改文件。').readonly,true);
 assert.equal(taskIntent('把这个项目修到符合 README 的要求').repair,true);
 assert.equal(taskIntent('修复这个项目，不要运行测试').verify,false);
 assert.equal(taskIntent('分析这篇演讲的内容').project,false);
});
test('wrong path, version check, todo or passing different suite cannot clear failure',()=>{
 const s=setup();
 run(s,1);read(s);progress(s,call('todo_write',{todos:[{status:'pending'}]}),receipt(),work);
 assert.match(progressProblem(s),/尚未修复/);
 edit(s);read(s);run(s,0,'node -v');run(s,0,'node --test other.js');run(s,0,cmd,{cwd:path.join(work.cwd,'other')});
 assert.match(progressProblem(s),/原命令/);
 run(s,0);assert.equal(progressProblem(s),'');
 edit(s);read(s);assert.match(progressProblem(s),/最后一次/);
 run(s,0,'echo pass');assert.ok(progressProblem(s));
});
test('multiple suite failures need independent verification',()=>{
 const s=setup();run(s,1);run(s,1,'node --test ranges.test.cjs');edit(s);read(s);
 run(s,0);assert.equal(s.checks.size,1);
 run(s,0,'node --test ranges.test.cjs');assert.equal(progressProblem(s),'');
});
test('partially applied patches still invalidate the affected file',()=>{
 const s=setup();
 const r=receipt({operations:[{status:'completed',changes:[{path:'main.py',before:'x',after:'y'}]},{status:'failed'}]});
 assert.ok(outcome('apply_patch',r).failed);
 progress(s,call('apply_patch',{}),r,work);
 read(s,'wrong.py');assert.equal(s.dirty.size,1);
 read(s);assert.equal(s.dirty.size,0);
});
test('missing data can be reported, fabricated success cannot',()=>{
 const s=setup('运行项目校验。只检查，不能修改文件。');
 assert.ok(progressProblem(s));run(s,1,'node validate.cjs');
 assert.ok(canReportBlocker(s,'缺少名单，无法完成校验。'));
 assert.equal(canReportBlocker(s,'文件缺少，但测试已通过。'),false);
 assert.match(denyCall(s,call('edit',{file_path:'main.py'}),work),/仅允许检查/);
});
test('safety checks guard workspace, symlink-independent traversal, patch destinations and Windows defaults',()=>{
 const s=setup();
 for(const a of [{path:'.'},{path:'D:\\project',destination:'copy.txt'}])
  assert.match(denyCall(s,call('mcp__windows__FileSystem',a),work),/桌面/);
 assert.match(denyCall(s,call('pwsh',{workdir:'..'}),work),/超出/);
 assert.match(denyCall(s,call('apply_patch',{input:'*** Update File: x\n*** Move to: ../escape.txt\n'}),work),/超出/);
 assert.match(denyCall(s,call('edit',{file_path:'test_app.py'}),work),/测试/);
 assert.equal(denyCall(s,call('read',{file_path:'main.py'}),work),undefined);
 assert.equal(denyCall(s,call('classroom',{path:'../file'}),work),undefined);
 assert.equal(denyCall(setup('打开指定的文件'),call('mcp__windows__FileSystem',{path:'C:\\Users\\example'}),work),undefined);
 assert.match(denyCall(s,call('pwsh',{justification:'run'}),work),/不要增加/);
});
test('repeated writes and reads are blocked without blocking the post-edit test',()=>{
 const s=setup();edit(s);
 assert.match(denyCall(s,call('write',{content:'fixed',file_path:'main.py'}),work),/重复/);
 assert.equal(denyCall(s,call('write',{content:'different',file_path:'main.py'}),work),undefined);
 read(s);read(s);
 assert.match(denyCall(s,call('read',{file_path:'main.py'}),work),/连续/);
 run(s,1);edit(s);assert.equal(denyCall(s,call('pwsh',{command:cmd}),work),undefined);
});
test('resume uses existing session events only, stops at a workspace change and requires fresh verification',()=>{
 const events=[{type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:request}]}}];
 function push(id,name,args,text){
  events.push({type:'tool/call',data:{callId:id,name,arguments:JSON.stringify(args)}},{type:'tool/result',data:{message:{toolCallId:id,isError:false,content:[{type:'text',text}]}}});
 }
 push('a','pwsh',{command:cmd},'test failed\n[exit code: 1]');
 push('b','write',{file_path:'main.py',content:'sensitive-code'},'saved');
 push('c','todo_write',{todos:[{status:'pending'}]},'updated');
 const s=setup('请继续');resume(s,events);assert.ok(s.resumed);assert.equal(s.changes,1);assert.equal(s.pending,1);
 assert.equal(s.checks.size,1);assert.equal(s.dirty.size,1);assert.doesNotMatch(instructions(s),/sensitive-code/);
 const another=setup('继续');resume(another,[...events,{type:'workspace-root/change'}]);assert.ok(!another.resumed);
});
test('actual stopping hook steers a plan, keeps correction state and terminates after successful reread/retest',async()=>{
 const hooks={},steering=[],defs=[],signal=new AbortController().signal;
 const agent={session:{header:work,snapshotEvents:()=>[{type:'assistant/message',data:{message:{content:[{type:'text',text:'I will start with the first change.'}]}}}]},steer:m=>steering.push(m)};
 const ctx={effect:fn=>fn(),on:(k,v)=>{hooks[k]=v;},systemPrompt:{section(){}},tools:{schemas:()=>[],register:d=>defs.push(d)}};
 applyToolDiscipline(ctx,{maxEvidenceRetries:2});
 const messages=[{source:{kind:'user'},content:[{type:'text',text:request}]}],p={agent,signal,turn:1};
 await hooks['agent/pre-step'](p,async()=>({kind:'enter',messages}));
 const result=(name,a,v)=>hooks['tools/result']({agent,name,arguments:a},receipt(v));
 const post=await hooks['tools/post-execute']({agent,name:'pwsh',signal},receipt({exitCode:1}),async()=>({kind:'accept'}));
 assert.match(JSON.stringify(post.content),/退出码 1/);
 result('pwsh',{command:cmd},{exitCode:1});
 hooks['agent/turn-stopping'](p);assert.equal(steering.length,1);
 await hooks['agent/pre-step'](p,async()=>({kind:'enter',messages:steering}));
 result('edit',{file_path:'main.py'},{});result('read',{file_path:'main.py'},{});
 hooks['agent/turn-stopping'](p);assert.equal(steering.length,2);
 result('pwsh',{command:cmd},{exitCode:0});hooks['agent/turn-stopping'](p);assert.equal(steering.length,2);
});
test('Node IPC errors require the same test file in the same workspace',()=>{
 const s=setup();
 const label='node --test sample.test.cjs';
 progress(s,call('pwsh',{command:label}),receipt({exitCode:1},'Error: spawn EPERM at node:internal/test_runner/runner:562'),work);
 run(s,0,'node other.test.cjs');assert.match(progressProblem(s),/子进程/);
 edit(s);read(s);run(s,0,'node sample.test.cjs',{cwd:path.join(work.cwd,'other')});assert.ok(s.launchFailure);
 run(s,0,'node sample.test.cjs');
 assert.equal(s.launchFailure,null);
 assert.ok(s.checks.size);
 run(s,0,'node other.test.cjs');assert.equal(progressProblem(s),'');
});
