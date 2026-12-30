import test from 'node:test';
import assert from 'node:assert/strict';
import {registerGemmaSteps} from '../lib/gemma-steps.js';

const route={provider:'ollama',model:'gemma4:12b-it-qat'};
function env(config={}) {
  const on={},journal=[],states=new WeakMap();
  const ctx={on:(k,fn)=>on[k]=fn};
  registerGemmaSteps(ctx,states,text=>({text}),config);
  let header;
  const agent={session:{requestHeader:()=>header,append:(...params)=>journal.push(params)}};
  const state={turn:1,task:{project:true,verify:true},workspace:{remote:false},dirty:new Set()};
  states.set(agent,state);
  const controller=new AbortController(),p={agent,turn:1,step:2,signal:controller.signal};
  const request=async(base=route)=>{
    const controls=await on['agent/request'](p,async()=>Object.freeze({...base}));
    header={config:controls};
    return controls;
  };
  const emit=(type,extra)=>on['agent/assistant-stream']({agent,frame:{...p,attemptId:'id',type,...extra}});
  const attempt=(...chunks)=>{emit('start');for(const chunk of chunks)emit('chunk',{chunk})};
  const finish=(kind='max-tokens',extra={},other)=>on['agent/request-finish'](
    {...p,attemptId:'id',reason:{kind},config:route,...extra},async()=>other);
  return {on,state,controller,request,attempt,finish,journal,p};
}
test('project output ceiling expires with the task without changing model, effort or explicit controls',async()=>{
  const t=env(),base={...route,reasoningEffort:'low',temperature:0.5};
  const limited=await t.request(base);
  assert.deepEqual(limited,{...base,maxTokens:2048});
  assert.deepEqual(await t.request(limited),limited);
  t.state.task.verify=false;
  assert.deepEqual(await t.request(limited),base);
  t.state.task.verify=true;
  for (const maxTokens of [500,2048,6000])assert.deepEqual(await t.request({...base,maxTokens}),{...base,maxTokens});
  assert.equal((await t.request(base)).maxTokens,2048);
  assert.deepEqual(await t.request({...limited,model:'other'}),{...base,model:'other'});
  assert.deepEqual(await t.request({...base,provider:'other'}),{...base,provider:'other'});
  t.state.longOutput=true;assert.deepEqual(await t.request(base),base);
  t.state.longOutput=false;t.state.workspace.remote=true;assert.deepEqual(await t.request(base),base);
  assert.deepEqual(env({gemmaStepTokens:0}).on,{});
});
test('one uncommitted attempt per step may recover, never schedule a tool or retain private text',async()=>{
  const t=env();
  t.attempt({type:'reasoning-delta',text:'private'});
  const action=await t.finish();assert.equal(action.kind,'retry');
  assert.equal(t.journal.length,0);
  await action.beforeResend();
  assert.equal(t.journal.length,1);assert.equal(t.journal[0][0],'user/message');
  assert.doesNotMatch(JSON.stringify([t.state,t.journal]),/private/);
  t.attempt();assert.equal(await t.finish(),undefined);
  assert.ok(t.state.stopAfterLimit);
});
test('a second recovery requires a new step AND new task results and is the last',async()=>{
  const t=env();
  t.attempt();assert.equal((await t.finish()).kind,'retry');
  t.p.step++;t.attempt();assert.equal(await t.finish(),undefined);
  t.state.successes=1;t.attempt();assert.equal((await t.finish()).kind,'retry');
  t.p.step++;t.state.successes=2;t.attempt();assert.equal(await t.finish(),undefined);
  assert.equal(t.state.stopAfterLimit,true);
});
test('a truncated plan can recover while a test is pending, a useful answer survives',async()=>{
  const t=env(),text={type:'text-delta',text:'short'};
  t.attempt(text);assert.equal(await t.finish('stop'),undefined);
  t.state.ran=true;
  assert.equal(await t.finish(),undefined);
  t.state.dirty.add('a');
  t.attempt(text);assert.equal((await t.finish()).kind,'retry');
  t.attempt(text);assert.equal(await t.finish('stop'),undefined);
  assert.equal(t.state.stopAfterLimit,false);
});
test('do not retry tools, a different route, a different attempt, compaction, errors or cancellations',async()=>{
  for(const chunk of [{type:'block-start',blockType:'tool-call'},{type:'tool-call-delta'},{type:'block-end',block:{type:'tool-call'}}]){
    const t=env();t.attempt(chunk);assert.equal(await t.finish(),undefined);
  }
  const t=env();t.attempt();
  for(const extra of [{attemptId:'other'},{turn:2},{step:4},{config:{...route,provider:'another'}},{reason:{kind:'max-tokens',maxTokens:12}}])
    assert.equal(await t.finish('max-tokens',extra),undefined);
  for(const kind of ['tool-calls','error','aborted'])assert.equal(await t.finish(kind),undefined);
  const other={kind:'retry',owner:'another listener'};
  assert.equal(await t.finish('max-tokens',{},other),other);
  const action=await t.finish('stop');
  t.controller.abort();
  await assert.rejects(action.beforeResend(),{name:'AbortError'});
  assert.equal(t.journal.length,0);
  const off=env({maxEvidenceRetries:0});off.attempt();assert.equal(await off.finish(),undefined);
  const remote=env();remote.state.workspace.remote=true;remote.attempt();assert.equal(await remote.finish(),undefined);
});
