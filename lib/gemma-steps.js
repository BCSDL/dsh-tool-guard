// A request never executes tools until the loop commits the completed message.
// Track shape only. Do not keep model text, reasoning, tool inputs or outputs.
const target=c=>c?.provider==='ollama'&&c.model==='gemma4:12b-it-qat';
function eligible(s,p) {
  return !!s && s.turn===p.turn && !p.signal?.aborted && !s.workspace?.remote && s.task?.project;
}

export function registerGemmaSteps(ctx, states, notice, config={}) {
  const cap=config.gemmaStepTokens??2048;
  if(!cap)return;
  const ceilings=new WeakMap();
  // DSH 0.4 still exposes this legacy control waterfall. AgentOptions only
  // seeds the first header, and route-wide defaults affect unrelated calls.
  // Use no internal methods, never change a selection or a frozen header.
  ctx.on('agent/request',async(p,next)=>{
    const base=await next(),s=states.get(p.agent);
    if(!base || p.signal?.aborted || typeof p.agent.session?.requestHeader!=='function')return base;
    if(s)s.localGemma=target(base);
    const installed=ceilings.get(p.agent);
    // DSH folds the last non-default control into its next proposal. Restore
    // only our own value, never an explicit limit set by another listener.
    const ours=installed!==undefined && base.maxTokens===installed &&
      p.agent.session.requestHeader()?.config?.maxTokens===installed;
    const wantsCap=target(base)&&eligible(s,p)&&s.task.verify&&!s.longOutput;
    if(wantsCap && (base.maxTokens===undefined||ours)){
      ceilings.set(p.agent,cap);
      return {...base,maxTokens:cap};
    }
    ceilings.delete(p.agent);
    if(!ours)return base;
    const restored={...base};
    delete restored.maxTokens;
    return restored;
  });

  ctx.on('agent/assistant-stream',({agent,frame:f})=>{
    const s=states.get(agent);
    if(!s?.task?.project||s.workspace?.remote)return;
    if(f.type==='start'){
      s.attempt=f.turn===s.turn?{id:f.attemptId,step:f.step,visible:false,tool:false}:null;
      s.stopAfterLimit=false;
      return;
    }
    const a=s.attempt;
    if(!a||a.id!==f.attemptId||f.type!=='chunk')return;
    const c=f.chunk;
    if(c.type==='tool-call-delta'||c.blockType==='tool-call'||c.block?.type==='tool-call')a.tool=true;
    if((c.type==='text-delta'&&c.text?.trim())||(c.block?.type==='text'&&c.block.text?.trim()))a.visible=true;
  });
  ctx.on('agent/request-finish',async(p,next)=>{
    const s=states.get(p.agent),a=s?.attempt;
    if(!eligible(s,p)||!target(p.config)||!a||a.id!==p.attemptId||a.step!==p.step||
        p.reason.maxTokens!==undefined||!['max-tokens','stop'].includes(p.reason.kind))return next();
    const action=await next();
    if(action!==undefined||p.signal.aborted)return action;
    const cut=p.reason.kind==='max-tokens';
    if(cut)s.stopAfterLimit=true;
    const waiting=s.task.verify && !s.longOutput &&
      (!s.ran||s.checks?.size||s.dirty?.size||s.launchFailure);
    if(a.tool||(a.visible&&!(cut&&waiting)))return;
    // One retry per step. A second recovery in this task requires a new
    // successful task tool receipt, even if the host steps forward.
    s.stopAfterLimit=true;
    const receipts=s.successes??0;
    if((s.recoveries??0)>=Math.min(2,config.maxEvidenceRetries??3)||
       s.recoveryStep===p.step||receipts<=(s.recoveryReceipts??-1))return;
    s.recoveryStep=p.step;
    s.recoveryReceipts=receipts;
    s.recoveries=(s.recoveries??0)+1;
    return {kind:'retry',beforeResend:async()=>{
      p.signal.throwIfAborted();
      const hint='上一步未能完成，工具没有执行。保留先前结果，直接调用下一项必要工具，参数简短、一次一个。不要重复已执行的命令。若需要编辑，用小段 edit。遇到真实阻碍请简要说明。'+
        (s.recoveries===2&&s.task.verify&&!s.ran?'如已核实项目校验命令，直接调用 pwsh，提供 command 和 description。先核实不熟悉的脚本，遵守用户限制。':'');
      p.agent.session.append('user/message',notice(hint),{surfaceOp:'append'});
    }};
  });
}
