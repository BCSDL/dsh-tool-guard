import {randomUUID} from 'node:crypto';

// The session header is the original checkout. A later workspace-root/change
// can select a different local directory or an entirely different host.
export function workspaceFor(ctx, agent) {
  const session = agent?.session;
  const wd = session && ctx.get?.('workingDirectory');
  const host = wd?.host?.(session);
  if (host) return {cwd:host.cwd, remote:true};
  return {cwd:wd?.get?.(session) ?? session?.header?.cwd ?? process.cwd(), remote:false};
}

// A registry entry can own callbacks, host state and private metadata. Expose
// only its model-facing fields, including any restrictions on a nested call.
export function schemaFor({name, description, parameters, deferLoading}) {
  return {name, description, parameters, ...(deferLoading === true ? {deferLoading} : {})};
}

export function visibleSchemas(tools, agent) {
  // 0.4 root registries return only directly callable entries. A restricted
  // preset or PTC agent must never fall back to the unscoped registrations.
  if (typeof tools.getAll === 'function') return tools.getAll(agent).map(schemaFor);
  return tools.schemas(agent).map(schemaFor);
}

export async function executeProbe(tools, {agent, signal}, name, args) {
  signal.throwIfAborted();
  const id = randomUUID();
  if (typeof tools.getAll !== 'function' && typeof tools.setExecutor !== 'function') {
    // Original 0.2.0 runtime: one invocation whose arguments are already parsed.
    const result = await tools.execute({agent, signal, callId:id, name, arguments:args});
    signal.throwIfAborted();
    return {result, contexts:result.additionalContexts ?? []};
  }
  // 0.2.1-rc.2 and later accept ToolBatchInput. These calls have no committed
  // model step yet. DSH handles authorization and emits the tools/result event.
  const call = {type:'tool-call', id, name, arguments:JSON.stringify(args)};
  const batch = await tools.execute({agent, signal, calls:[call]});
  signal.throwIfAborted();
  const entry = batch?.results?.[0];
  if (!entry?.result || batch.results.length !== 1 || entry.callId !== id) {
    // Do not replay a settled operation when the host supplied a bad receipt.
    throw new Error('Unexpected DSH batch receipt for '+name);
  }
  return {result:entry.result, contexts:batch.additionalContexts ?? []};
}
