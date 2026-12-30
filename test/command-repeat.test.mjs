import test from 'node:test';
import assert from 'node:assert/strict';
import {allowsRepeatedChecks,denialForCommand,observeCommand} from '../lib/command-repeat.js';

const workspace={cwd:'C:\\work\\project',remote:false};
const state=(text='请修复项目并复测')=>({task:{project:true,repair:true,repeatChecks:allowsRepeatedChecks(text)},turn:1,changes:0});
const shell=(command='node ranges.test.cjs',args={},name='pwsh')=>({name,definition:{name},arguments:{command,...args}});
const receipt=(code=1,extra={},output='AssertionError: SECRET_FROM_SOURCE')=>({
  isError:false,value:{kind:'foreground',exitCode:code,...extra},content:[{type:'text',text:output}],
});
const record=(s,e=shell(),r=receipt(),w=workspace,flags={})=>observeCommand(s,e,r,w,{failed:r.value?.exitCode!==0,...flags});
const denial=(s,e=shell(),w=workspace)=>denialForCommand(s,e,w);

test('consecutive duplicates preserve the real failure without copying logs',()=>{
  for (const command of ['node ranges.test.cjs','node --test ranges.test.cjs','python -B -m unittest -v test_ledger.py','python -m pytest -q','npm test']) {
    const s=state(),e=shell(command);
    record(s,e);
    const msg=denial(s,shell(command,{description:'rephrased'}));
    assert.match(msg,/退出码 1.*AssertionError/);
    assert.doesNotMatch(msg,/SECRET/);
    assert.equal(denial(s,e),msg,'pre-execute and dispatch may each inspect the call');
    assert.equal(record(s,e,{isError:true,error:{message:msg}}),true);
    assert.equal(denial(s,e),msg,'a third launch must not slip through');
    assert.equal(record(s,e,{isError:true,error:{message:msg}}),true);
    assert.equal(denial(s,e),msg);
    record(s,{name:'read',arguments:{file_path:'lib.js'}},{value:{}});
    assert.equal(denial(s,e),undefined);
  }
});

test('repeated denials after a passing suite do not extend its original deadline',t=>{
  let now=100;
  t.mock.method(performance,'now',()=>now);
  const s=state(),e=shell('python -B -m unittest -v test_ledger.py');
  record(s,e,receipt(0,{},'Ran 3 tests in 0.001s\nOK'));
  for (now of [200,300,60099]) {
    const msg=denial(s,e);
    assert.match(msg,/退出码 0/);
    assert.equal(record(s,e,{isError:true,error:{message:msg}}),true);
  }
  now=60101;
  assert.equal(denial(s,e),undefined);
});

test('successful verification keeps its evidence but can run again after a change or new turn',()=>{
  for (const advance of [
    s=>{s.changes++}, s=>{s.turn++}, s=>{s.task={...s.task}},
    s=>record(s,{name:'edit',arguments:{file_path:'logic.py'}},{value:{}}),
    s=>record(s,shell('git status'),receipt(0)),
    s=>record(s,{name:'read',arguments:{file_path:'test.py'}},{value:{}}),
  ]){
    const s=state();
    record(s,shell(),receipt(0,{},'tests 3\npass 3\nfail 0'));
    assert.match(denial(s),/退出码 0/);
    advance(s);
    assert.equal(denial(s),undefined);
  }
});

test('a Node runner spawn failure blocks a duplicate launch, not the same-file direct test or a real permission retry',()=>{
  const s=state(),e=shell('node --test ranges.test.cjs');
  const diagnostic='Error: spawn EPERM at TestContext (node:internal/test_runner/runner:562:21)';
  record(s,e,receipt(1,{},diagnostic));
  assert.match(denial(s,e),/子进程.*node ranges.test.cjs/);
  assert.equal(denial(s,shell('node ranges.test.cjs')),undefined);
  for(const r of [receipt(1,{},'EPERM'),receipt(1,{},diagnostic+' [sandbox: denied]'),
                  receipt(1,{sandbox:{denied:true}},diagnostic),receipt(1,{timedOut:true},diagnostic)]){
    record(s,e,r);assert.equal(denial(s,e),undefined);
  }
  const repeated=state('连续执行两次测试');
  record(repeated,e,receipt(1,{},diagnostic));assert.equal(denial(repeated,e),undefined);
});
test('key uses actual directory, native tool and execution arguments',()=>{
  const s=state();
  record(s,shell(),receipt(1,{cwd:'C:\\work\\Project\\unit'}));
  assert.equal(denial(s),undefined);
  assert.ok(denial(s,shell(undefined,{workdir:'.\\unit'})));
  for(const extra of [{timeoutMs:5000},{sandbox_permissions:'require_escalated'},{justification:'retry'},{env:{FOO:'1'}},{run_in_background:true}]){
    assert.equal(denial(s,shell(undefined,{workdir:'unit',...extra})),undefined);
  }
  assert.equal(denial(s,shell('node other.test.cjs',{workdir:'unit'})),undefined);
  assert.equal(denial(s,shell(undefined,{workdir:'unit'},'bash')),undefined);
  const linux={cwd:'/mnt/project'},bash=shell('pytest -v',{},'bash');
  record(s,bash,receipt(1,{cwd:'/mnt/project'}),linux);
  assert.ok(denial(s,bash,linux));
  assert.equal(denial(s,bash,{cwd:'/mnt/PROJECT'}),undefined);
  assert.equal(denial(s,bash,{...linux,remote:true}),undefined);
});

test('repeat requests, monitoring and variable output remain available',()=>{
  for(const intent of ['连续跑测试','重试三遍','做2轮测试','监控构建结果','请再跑一遍','检查偶发失败','loop until passing','run twice','repeat the tests','check flaky tests','keep polling']){
    const s=state(intent);
    record(s);assert.equal(denial(s),undefined,intent);
  }
  for(const cmd of ['npm test -- --watch','node validate.cjs','git status','node -v','node tests.js; ls','pytest | tee file','python -m unittest > out','node e2e.test.js','pytest integration','npm run test:live','node --test\n']){
    const s=state(),e=shell(cmd);record(s,e);assert.equal(denial(s,e),undefined,cmd);
  }
  for(const text of ['Run ID: a1\nfailed','random seed: 10\nfailed','spawn EPERM\nfailed','connection timeout\nfailed','permission denied\nfailed','ENOTFOUND','[exit code: 1]']){
    const s=state();record(s,shell(),receipt(1,{},text));assert.equal(denial(s),undefined,text);
  }
});

test('no action outside project native foreground execution or with uncertain receipts',()=>{
  for(const name of ['mcp__windows__PowerShell','exec_command','terminal','read','unknown']){
    const s=state(),e=shell(undefined,{},name);record(s,e);assert.equal(denial(s,e),undefined);
  }
  for(const r of [
    {content:[{type:'text',text:'failed\n[exit code: 1]'}]},
    {isError:true,error:{message:'approval declined'}},
    ...[{signal:'SIGINT'},{timedOut:true},{aborted:true},{stdout:{truncated:true}},{sandbox:{denied:true}},
        {sandbox:{runnerFailed:true}},{kind:'background'},{jobId:'job'}].map(v=>receipt(1,v)),
  ]) {
    const s=state();record(s,shell(),r);assert.equal(denial(s),undefined);
  }
  const s=state();s.task.project=false;record(s);assert.equal(denial(s),undefined);
  assert.equal(denial(undefined),undefined);
});
