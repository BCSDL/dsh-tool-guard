import test from 'node:test';
import assert from 'node:assert/strict';
import {applyToolDiscipline,missingEvidence} from '../lib/tool-discipline.js';
import {executeProbe} from '../lib/tool-runtime.js';
function registerDocumentTools(ctx,worker){ctx.tools.register({name:'read_document',parameters:{},async execute(args,exec){const files=currentFiles(exec.agent);const value=await worker.call('document',{path:args.path||ctx.get('attachments').fileHostPath(files[0])});return JSON.stringify(value);},output:{render:(_args,text)=>[{type:'text',text}]}});}
import {currentFiles} from '../lib/shared/attachments.js';

function harness(){
 const handlers={},definitions=new Map(),calls=[],steering=[];
 const agent={session:{header:{cwd:process.cwd()},snapshotEvents:()=>[]},steer:m=>steering.push(m)};
 const ctx={effect(fn){return fn();},on(name,fn){handlers[name]=fn;},systemPrompt:{section(){}},get(){return {fileHostPath:()=>'/fixture.pdf',async *readFileStream(){yield new Uint8Array([1]);}}},tools:{register(d){definitions.set(d.name,d);return ()=>{};},schemas(){return [...definitions.values()].map(({name,description,parameters})=>({name,description,parameters}));},async execute(exec){calls.push(exec);let result;
  try{const d=definitions.get(exec.name);if(!d)throw Error('Unknown tool');const value=await d.execute(exec.arguments,exec);result={isError:false,content:d.output.render(exec.arguments,value)};}catch(error){result={isError:true,content:[{type:'text',text:error.message}]};}
  handlers['tools/result']?.(exec,result);return result;
 }}};
 return {ctx,handlers,agent,calls,steering};
}
const signal=()=>new AbortController().signal;
const user=content=>({source:{kind:'user'},content});
function batchHarness(version){
 const h=harness(),tools=h.ctx.tools,{execute,schemas}=tools;
 if(version==='0.4'){
  tools.getAll=agent=>{
   assert.equal(agent,h.agent);
   return schemas().map(t=>({...t,output:{private:'hidden'},deferLoading:true}));
  };
  delete tools.schemas;
 }else tools.setExecutor=()=>{};
 tools.execute=async input=>{
  assert.equal(input.agent,h.agent);
  assert.equal(input.log,undefined);
  assert.equal(input.calls.length,1);
  const [call]=input.calls;
  assert.equal(call.type,'tool-call');
  assert.equal(typeof call.arguments,'string');
  assert.ok(call.id);
  const result=await execute({agent:input.agent,signal:input.signal,callId:call.id,name:call.name,arguments:JSON.parse(call.arguments)});
  return {results:[{callId:call.id,result}],additionalContexts:[{content:[{type:'text',text:'notice-'+call.name}]}],concluded:false};
 };
 return h;
}
for(const version of ['0.2.2','0.4'])test(version+' batch probes use scoped tools and preserve evidence and notices once',async()=>{
 const h=batchHarness(version);
 registerDocumentTools(h.ctx,{async call(){return {text:'real document'};}});
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'text',text:'读取附件'},{type:'file',attachment:{name:'lesson.pdf',attachmentId:'abc',bytes:1}}])];
 const payload={agent:h.agent,messages,turn:1,signal:signal()};
 const result=await h.handlers['agent/pre-step'](payload,async()=>({kind:'enter',messages}));
 assert.deepEqual(h.calls.map(c=>c.name),['tool_context','read_document']);
 assert.deepEqual(h.calls[1].arguments,{attachment:'lesson.pdf',limit:3,images:true});
 assert.notEqual(h.calls[0].callId,h.calls[1].callId);
 assert.match(JSON.stringify(result.messages),/real document/);
 assert.equal(result.messages.filter(m=>m.content[0].text==='notice-read_document').length,1);
 await h.handlers['agent/turn-stopping'](payload);
 assert.equal(h.steering.length,0);
 const help=await executeProbe(h.ctx.tools,payload,'tool_help',{name:'tool_context'});
 const schema=JSON.parse(help.result.content[0].text);
 assert.equal(schema.name,'tool_context');
 assert.equal(schema.output,undefined);
 if(version==='0.4')assert.equal(schema.deferLoading,true);
});
test('restricted roots never fall back to hidden tools, and rejected steps are untouched',async()=>{
 const h=batchHarness('0.4');
 registerDocumentTools(h.ctx,{async call(){throw Error('hidden');}});
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 h.ctx.tools.getAll=()=>[{name:'run_code',parameters:{}}];
 const messages=[user([{type:'file',attachment:{name:'lesson.pdf'}}])];
 const payload={agent:h.agent,messages,turn:1,signal:signal()};
 const result=await h.handlers['agent/pre-step'](payload,async()=>({kind:'enter',messages}));
 assert.match(JSON.stringify(result.messages),/未开放/);
 assert.equal(h.calls.length,0);
 h.ctx.tools.getAll=()=>{throw Error('must not enumerate');};
 const stop={kind:'stop'};
 assert.equal(await h.handlers['agent/pre-step'](payload,async()=>stop),stop);
});
test('nested failures use the scoped schema and omit implementation metadata',async()=>{
 const h=batchHarness('0.4');
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const exec={name:'inner',agent:h.agent,signal:signal(),schema:{name:'inner',parameters:{visible:true},output:{private:true}},definition:{name:'inner',parameters:{private:true}}};
 const result=await h.handlers['tools/post-execute'](exec,{isError:true},async()=>({kind:'accept'}));
 assert.match(JSON.stringify(result.additionalContexts),/visible/);
 assert.doesNotMatch(JSON.stringify(result.additionalContexts),/private/);
});
test('invalid batch receipts do not replay probes and cancellation stops dispatch',async()=>{
 let count=0;
 const tools={getAll:()=>[],async execute(){count++;return {results:[{callId:'wrong',result:{}}]};}};
 await assert.rejects(executeProbe(tools,{signal:signal()},'tool_context',{}),/batch receipt/);
 await assert.rejects(executeProbe(tools,{signal:AbortSignal.abort()},'tool_context',{}),{name:'AbortError'});
 assert.equal(count,1);
});
test('host-owned runtime memory emits a separate durable warning without claiming removal',async()=>{
 const h=batchHarness('0.4');
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'text',text:'hello'}])];
 const memory={source:{kind:'runtime-context'},content:[{type:'text',text:'# DSH memory\nread_document fails with a sandbox error'}]};
 const decision=await h.handlers['agent/pre-step']({agent:h.agent,messages,turn:1,signal:signal()},async()=>({kind:'enter',messages:[...messages,memory]}));
 assert.equal(decision.messages[1],memory);
 const hints=JSON.stringify(decision.messages.filter(m=>m.source?.kind==='tool-discipline'));
 assert.match(hints,/可能过期/);assert.doesNotMatch(hints,/已过滤/);
});
test('downstream admission can remove an upload before any preflight reads it',async()=>{
 const h=batchHarness('0.4');
 registerDocumentTools(h.ctx,{async call(){throw Error('not admitted');}});
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'file',attachment:{name:'removed.pdf'}}])];
 const result=await h.handlers['agent/pre-step']({agent:h.agent,messages,turn:1,signal:signal()},async()=>({kind:'enter',messages:[]}));
 assert.deepEqual(h.calls,[]);assert.deepEqual(result.messages,[]);
});
test('native image blocks are visual input, not file-store uploads or directory requests',async()=>{
 const h=batchHarness('0.4');
 registerDocumentTools(h.ctx,{async call(){throw Error('not a file');}});
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 for(const turn of [1,2]){
  const messages=[user([{type:'text',text:'读取附件，图片好看吗？'},{type:'image',attachment:{attachmentId:'abc'},offloaded:turn===2}])];
  const payload={agent:h.agent,messages,turn,signal:signal()};
  await h.handlers['agent/pre-step'](payload,async()=>({kind:'enter',messages}));
  await h.handlers['agent/turn-stopping'](payload);
  assert.equal(h.steering.length,turn-1);
 }
 assert.deepEqual(h.calls.map(c=>c.name),['tool_context','tool_context']);
});
test('workspace changes affect tool_context and relative reread verification',async()=>{
 const h=batchHarness('0.4');
 let cwd=process.cwd()+'/new';
 h.ctx.get=name=>name==='workingDirectory'?{get:session=>{assert.equal(session,h.agent.session);return cwd;}}:undefined;
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'text',text:'修改代码'}])];
 const payload={agent:h.agent,messages,turn:1,signal:signal()};
 const decision=await h.handlers['agent/pre-step'](payload,async()=>({kind:'enter',messages}));
 assert.equal(JSON.parse(decision.messages.at(1).content[1].text).cwd,cwd);
 const emit=name=>h.handlers['tools/result']({agent:h.agent,name,arguments:{file_path:'project.js'}},{content:[{type:'text',text:'OK'}]});
 emit('write');cwd=process.cwd();emit('read');await h.handlers['agent/turn-stopping'](payload);
 assert.equal(h.steering.length,1);
 cwd=process.cwd()+'/new';emit('read');await h.handlers['agent/turn-stopping'](payload);
 assert.equal(h.steering.length,1);
});
test('a remote workspace never auto-scans local photo paths',async()=>{
 const h=batchHarness('0.4');
 h.ctx.get=()=>({host:()=>({cwd:'/remote'})});
 h.ctx.tools.register({name:'photo_catalog',parameters:{}});
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'text',text:'在 "D:\\Photos" 中挑选最佳照片'}])];
 const decision=await h.handlers['agent/pre-step']({agent:h.agent,messages,turn:1,signal:signal()},async()=>({kind:'enter',messages}));
 const env=JSON.parse(decision.messages[1].content[1].text);
 assert.equal(env.cwd,'/remote');assert.equal(env.remote,true);
 assert.deepEqual(h.calls.map(c=>c.name),['tool_context']);
});
test('native attachments are read before first inference and exposed as durable evidence',async()=>{
 const h=harness();let reads=0;
 registerDocumentTools(h.ctx,{async call(op,args){reads++;assert.equal(op,'document');assert.equal(args.path,'/fixture.pdf');return {pages:[{page:1,text:'Verified calculus lesson'}],truncated:false};}});
 applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'file',attachment:{name:'lesson.pdf',attachmentId:'abc',bytes:1}}])];
 const result=await h.handlers['agent/pre-step']({agent:h.agent,messages,turn:1,signal:signal()},async()=>({kind:'enter',messages}));
 assert.equal(reads,1);assert.deepEqual(h.calls.map(c=>c.name),['tool_context','read_document']);
 assert.ok(result.messages.some(m=>JSON.stringify(m).includes('Verified calculus lesson')));
 assert.equal(currentFiles(h.agent)[0].name,'lesson.pdf');
 await h.handlers['agent/turn-stopping']({agent:h.agent,turn:1,signal:signal()});assert.equal(h.steering.length,0);
});
test('failed tools remain errors and evidence retries are bounded',async()=>{
 const h=harness();registerDocumentTools(h.ctx,{async call(){throw Error('corrupt PDF');}});applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'file',attachment:{name:'bad.pdf',attachmentId:'abc',bytes:1}}])];
 const result=await h.handlers['agent/pre-step']({agent:h.agent,messages,turn:1,signal:signal()},async()=>({kind:'enter',messages}));
 assert.ok(result.messages.some(m=>JSON.stringify(m).includes('isError=true')));
 for(let i=0;i<5;i++)await h.handlers['agent/turn-stopping']({agent:h.agent,turn:1,signal:signal()});
 assert.equal(h.steering.length,2);
});
test('a new attachment-free turn cannot reuse stale uploads',async()=>{
 const h=harness();applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 for(const [turn,content]of [[1,[{type:'file',attachment:{name:'old.pdf'}}]],[2,[{type:'text',text:'你好'}]]]){
  const messages=[user(content)];await h.handlers['agent/pre-step']({agent:h.agent,messages,turn,signal:signal()},async()=>({kind:'enter',messages}));
 }
 assert.deepEqual(currentFiles(h.agent),[]);assert.equal(h.calls.filter(c=>c.name==='tool_context').length,2);
});
test('write results invalidate evidence until the same file is reread; failures do not verify edits',async()=>{
 const h=harness();applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});const messages=[user([{type:'text',text:'修改代码'}])];
 await h.handlers['agent/pre-step']({agent:h.agent,messages,turn:1,signal:signal()},async()=>({kind:'enter',messages}));
 const emit=(name,isError=false)=>h.handlers['tools/result']({agent:h.agent,name,arguments:{file_path:'main.py'}},{isError,content:[{type:'text',text:'result'}]});
 emit('write');emit('read',true);await h.handlers['agent/turn-stopping']({agent:h.agent,turn:1,signal:signal()});assert.equal(h.steering.length,1);
 emit('read');await h.handlers['agent/turn-stopping']({agent:h.agent,turn:1,signal:signal()});assert.equal(h.steering.length,1);
});
test('missing source checks do not confuse an environment probe with web evidence',()=>{
 assert.match(missingEvidence({needsWeb:true,web:false,failures:0,successes:0,dirty:new Set()}),/联网/);
 assert.equal(missingEvidence({needsWeb:true,web:true,failures:0,successes:1,dirty:new Set()}),'');
 assert.match(missingEvidence({needsTaskEvidence:true,successes:0,failures:0,dirty:new Set()}),/任务工具/);
});
test('failed calls receive current tool schema without changing their error outcome',async()=>{
 const h=harness();applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const result=await h.handlers['tools/post-execute']({agent:h.agent,name:'tool_context',signal:signal()},{isError:true},async()=>({kind:'accept'}));
 assert.equal(result.kind,'accept');assert.ok(JSON.stringify(result.additionalContexts).includes('tool_context'));
 const help=h.calls.length;const schema=await h.ctx.tools.execute({agent:h.agent,name:'tool_help',arguments:{name:'tool_context'},signal:signal()});
 assert.equal(schema.isError,false);assert.ok(schema.content[0].text.includes('parameters'));assert.equal(h.calls.length,help+1);
});
test('time/photo requests do not inject irrelevant classroom searches and transient memory writes need provenance',async()=>{
 const h=harness();h.ctx.tools.register({name:'classroom_knowledge',parameters:{},async execute(){return '{}';},output:{render:()=>[{type:'text',text:'{}'}]}});applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'text',text:'现在几点？'}])];await h.handlers['agent/pre-step']({agent:h.agent,messages,turn:1,signal:signal()},async()=>({kind:'enter',messages}));
 assert.ok(!h.calls.some(x=>x.name==='classroom_knowledge'));
 const denied=await h.handlers['tools/pre-execute']({name:'memory_add',arguments:{content:'read_document fails with a sandbox error'}},async()=>({kind:'allow'}));assert.equal(denied.kind,'deny');
 const allowed=await h.handlers['tools/pre-execute']({name:'memory_add',arguments:{content:'User prefers Chinese'}},async()=>({kind:'allow'}));assert.equal(allowed.kind,'allow');
 const upstream=await h.handlers['tools/pre-execute']({name:'memory_add',arguments:{}},async()=>({kind:'deny',reason:'upstream restriction'}));assert.equal(upstream.reason,'upstream restriction');
});
test('directory photo selection automatically supplies real thumbnail content after a full scan',async()=>{
 const h=harness();h.ctx.tools.register({name:'photo_catalog',parameters:{},async execute(args){return JSON.stringify(args.operation==='scan'?{id:'a'.repeat(32),complete:true,selectedCount:12}: {imagesReturned:1,items:[{id:'image'}]});},output:{render:(_args,text)=>[{type:'text',text},{type:'image',attachment:{attachmentId:'fixture-image'}}]}});applyToolDiscipline(h.ctx,{maxEvidenceRetries:2});
 const messages=[user([{type:'text',text:'在 "D:\\fixture-nonexistent\\Photos" 中挑选最近1个月的最佳照片'}])];const result=await h.handlers['agent/pre-step']({agent:h.agent,messages,turn:1,signal:signal()},async()=>({kind:'enter',messages}));
 assert.deepEqual(h.calls.map(x=>x.arguments.operation).filter(Boolean),['scan','sheet']);assert.ok(result.messages.some(x=>x.content.some(p=>p.type==='image')));
});
