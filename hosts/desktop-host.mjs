// Embed only inside a trusted host. The callbacks and live caller identity
// never come from initialize, serialized configuration or tool arguments.
import {createHash} from 'node:crypto';
import {desktopProjectAction} from '../adapters/codex-desktop-ipc/projects.mjs';
import {directoryIdentity} from '../core/native-project.mjs';
import {desktopToolResult,desktopReadFailure,desktopReadiness} from '../adapters/codex-desktop-ipc/tool-results.mjs';
import {DesktopClient} from '../adapters/codex-desktop-ipc/desktop-client.mjs';
import {createMcpRuntime} from './mcp-server.mjs';
import {localPath} from '../core/project-settings.mjs';
import {getWorkflowRun,workflowDispatchPlacement} from '../core/workflow-run.mjs';
import {stateHome} from '../adapters/adapter-contract.mjs';

const source=new Set(['relay_request','relay_status','relay_cancel','relay_renew']);
const receiver=new Set(['relay_inbox','relay_inspect','relay_accept','relay_reconcile','projects','project_prepare','project_link','project_verify']);
const reads=new Set(['list_projects','list_threads','read_thread']);
const valid=id=>typeof id==='string'&&id.trim()&&!/\p{Cc}/u.test(id);

class HostClient extends DesktopClient {
  constructor(host,config){
    super({ipcFactory:null,config:async()=>config,controllerThreadId:host.controllerThreadId,controllerTurnId:host.controllerTurnId});
    this.host=host;
    if(typeof host.registerProject==='function')this.registerProject=async request=>{
      await this.current();
      return host.registerProject(request,{controllerThreadId:this.controllerThreadId,controllerTurnId:this.controllerTurnId});
    };
  }
  async transport(){throw Error('仅允许已确认的桌面工作流')}
  async current(){
    const live=await this.host.current();
    if(!live||live.controllerThreadId!==this.controllerThreadId||live.controllerTurnId!==this.controllerTurnId||
       !Array.isArray(live.tools))throw Error('桌面宿主连接或当前授权轮次已变化');
    return live.tools.filter(t=>t.namespace==='codex_app'&&this.permits(t.name));
  }
  async discover(){
    this.tools=[];
    this.tools=await this.current();
    return ['read_thread','list_projects','list_threads','create_thread'].every(name=>this.tools.some(t=>t.name===name));
  }
}

// The relay is creation-only. A local controller uses a separate, live host
// contract. No capability can be selected through an MCP request or a file.
class EmbeddedClient extends HostClient {
  permits(name){return reads.has(name)||name==='create_thread'}
  async readTask(job){
    const raw=await super.readTask(job);
    const turn=job.turnId?raw.turns.find(t=>t.id===job.turnId):raw.turns.length===1?raw.turns[0]:null;
    const inputs=turn?.items?.filter(i=>i.type==='functionCallOutput'&&i.namespace==='codex_app'&&i.name==='create_thread');
    const proof=inputs?.length===1&&!inputs[0].output?.truncated&&inputs[0].output?.text?.match(
      /^\s*<codex_delegation>\s*<source_thread_id>([^<]+)<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>\s*$/);
    const text=proof&&proof[2].replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
    const finals=turn?.items.filter(i=>i.type==='agentMessage'&&i.phase==='final_answer');
    if(!proof||proof[1]!==job.controller||createHash('sha256').update(text).digest('hex')!==job.promptSignature||
       (turn.status==='completed'&&(finals.length!==1||finals[0].truncated||finals[0].textTruncated)))
      throw Error('未核实桌面创建来源、原文或完整答复');
    return raw;
  }
  async call(name,args,{mutation=false}={}){
    if(!(await this.current()).some(t=>t.name===name)||mutation!==(name==='create_thread'))
      throw Error('未授予该桌面操作');
    if(mutation&&(args.target?.type!=='project'||args.target.environment?.type!=='local'||!valid(args.target.projectId)))
      throw Error('桌面转交仅允许创建本地项目会话');
    return this.host.call(name,args,{controllerThreadId:this.controllerThreadId,controllerTurnId:this.controllerTurnId});
  }
}

// Expose only this narrow function to the peer, never the underlying MCP runtime.
// The owner of the dedicated transport must attest its peer on every call.
export async function createRelayEndpoint({host,config,configDir}){
  if(typeof host?.current!=='function'||!config?.stateHome)throw Error('需要可信宿主和独立状态目录');
  const desktop=host.kind==='codex';
  if(desktop?(!valid(host.controllerThreadId)||!valid(host.controllerTurnId)||
      typeof host.authorize!=='function'||typeof host.call!=='function'):
     (!['claude','antigravity'].includes(host.kind)||!valid(host.conversationId)||!localPath(host.repoPath)))
    throw Error('宿主身份或授权能力不完整');
  const binding=desktop?{kind:host.kind,controllerThreadId:host.controllerThreadId,controllerTurnId:host.controllerTurnId,
    async authorize(request){
      await client.current();
      const decision=await host.authorize(request);
      await client.current();
      return decision;
    }}:{kind:host.kind,conversationId:host.conversationId,repoPath:host.repoPath};
  const client=desktop?new EmbeddedClient(host,config):null;
  const rt=await createMcpRuntime({config,configDir,desktopRelayHost:binding,
    adapters:desktop?{desktopClient:client}:{},workflowDesktopPolicy:desktop?{
      beforeSend:async details=>{
        await client.current();
        if(details.threadId)return {allowed:false,reason:'转交不能复用其他会话'};
        if(details.readOnly&&await host.enforceReadOnly?.(details)!==true)
          return {allowed:false,reason:'宿主未落实只读隔离，已拒绝派活'};
        return {allowed:true,readOnly:details.readOnly};
      },
    }:undefined});
  return async input=>{
    const args=structuredClone(input);
    if(!(desktop?receiver:source).has(args?.action))throw Error('该宿主不允许此操作');
    const current=async()=>{
      if(desktop)return client.current();
      const live=await host.current();
      if(Object.keys(binding).some(key=>live?.[key]!==binding[key]))throw Error('发起宿主会话或目录已变化');
    };
    await current();
    const result=await rt.callTool('codex_desktop',args);
    await current();
    return result;
  };
}

class WorkflowClient extends HostClient {
  #wiring;
  constructor(host,config,wiring){
    super(host,config);
    this.#wiring=wiring;
  }
  permits(name){return reads.has(name)||name==='create_thread'||name==='send_message_to_thread'}
  async health(){
    const status=await super.health();
    let readThread=false;
    try{
      const tools=await this.current();
      const has=name=>tools.some(t=>t.name===name);
      readThread=has('read_thread');
      status.workflowHost={binding:'live',createTool:has('create_thread'),followUpTool:has('send_message_to_thread')};
    }catch{
      status.workflowHost={binding:'unavailable'};
    }
    status.readiness=desktopReadiness(status,{...this.#wiring,readThread});
    return status;
  }
  async requireTool(name){
    if(!(await this.current()).some(t=>t.name===name))throw Error('当前宿主未授予该桌面操作');
  }
  async #invoke(name,args){
    await this.requireTool(name);
    const result=await this.host.call(name,args,{controllerThreadId:this.controllerThreadId,controllerTurnId:this.controllerTurnId});
    await this.requireTool(name);
    return result;
  }
  async call(name,args,{mutation=false}={}){
    if(mutation||!reads.has(name))throw Error('只能通过已核准的工作流发送');
    return this.#invoke(name,args);
  }
  async authorizeWorkflow(request){
    const {method,args,scope,workflow}=structuredClone(request);
    const create=method==='create_thread';
    if(scope!==this.controllerThreadId||!valid(workflow.projectId)||!valid(workflow.runId)||!valid(workflow.nodeId)||
       workflow.role!=='development'||!valid(request.jobId)||!args.prompt?.trim()||
       (create?(args.target?.type!=='project'||args.target.environment?.type!=='local'||args.target.projectId!==workflow.projectId):
         (method!=='send_message_to_thread'||args.hostId!=='local'||!valid(args.threadId)||args.threadId===scope)))
      throw Error('本次工作流与桌面宿主或目标不匹配');
    await this.requireTool(method);
    const decision=await this.host.authorize(structuredClone(request));
    await this.requireTool(method);
    if(decision?.accepted!==true)throw Error('宿主未批准本次桌面操作');
    let used=false;
    return async()=>{
      if(used)throw Error('该次授权已使用');
      used=true;
      return this.#invoke(method,args);
    };
  }
}

// Embed in the trusted local controller only. Never hand this runtime to a
// remote peer. UI operations use the same state and controller as dispatch.
export async function createDesktopWorkflowRuntime(options){
  return workflowRuntime(options);
}

async function workflowRuntime({host,config,configDir,readAfterSubmit=false},beforeSend,wiring){
  if(host?.kind!=='codex'||!valid(host.controllerThreadId)||!valid(host.controllerTurnId)||!config?.stateHome||
     ['current','call','authorize'].some(k=>typeof host[k]!=='function'))throw Error('需要活跃的 Codex 宿主及独立状态目录');
  const client=new WorkflowClient(host,config,wiring??{authorize:typeof host.authorize==='function',executeIsolated:false});
  await client.requireTool('list_projects');
  return createMcpRuntime({config,configDir,adapters:{desktopClient:client},workflowDesktopPolicy:{readAfterSubmit,beforeSend}});
}

const toolKey=name=>'mcp__codex_app__'+name;

// Read-only diagnostic for a controller without an embeddable live turn.
// It creates no task or binding and the result conveys no authority to send.
export async function verifyDesktopToolTarget(tools,target){
  return verifyTarget(tools,target);
}

// Compare the controller's own live reads with a separate plugin snapshot.
// Never copy paths, conversation data, raw errors or authority across the boundary.
export async function diagnoseDesktopTarget(tools,target,pluginStatus){
  const controller={target:'unverified',projectAccess:'not_checked',historyAccess:'not_checked',threadAccess:'not_checked'};
  try{
    controller.target=(await verifyTarget(tools,target??{},controller)).status;
  }catch{
    controller.reason??='verification_failed';
  }
  return {controller,plugin:desktopReadiness(pluginStatus)};
}

const readFields={list_projects:'projectAccess',list_threads:'historyAccess',read_thread:'threadAccess'};
async function verifyTarget(tools,{projectPath,projectId,threadId},report){
  function fail(reason,message){
    if(report)report.reason=reason;
    throw Error(message);
  }
  if(!valid(projectId)||!valid(threadId)||!localPath(projectPath))fail('invalid_target','请指定本地项目和会话');
  async function identityOf(path){
    try{return await directoryIdentity(path)}
    catch(error){
      if(report)report.reason='directory_unverified';
      throw error;
    }
  }
  const reader={async call(name,args){
    if(!reads.has(name))throw Error('仅允许桌面读取');
    try{
      if(typeof tools?.[toolKey(name)]!=='function')throw Error('缺少原生只读工具');
      const data=desktopToolResult(name,await tools[toolKey(name)](args));
      if(report)report[readFields[name]]='available';
      return data;
    }catch(error){
      if(report){
        report[readFields[name]]=desktopReadFailure(error);
        report.reason='read_failed';
      }
      throw error;
    }
  }};
  const identity=await identityOf(projectPath);
  const membership=()=>desktopProjectAction(reader,{action:'project_verify',projectPath,projectId,threadId});
  const result=await membership();
  if(result.status!=='verified')return {status:result.status};
  const {thread}=await reader.call('read_thread',{threadId,hostId:'local',turnLimit:1,includeOutputs:false});
  if(thread.id!==threadId||thread.kind!=='codex'||thread.hostId!=='local'||
     (thread.projectId!=null&&thread.projectId!==projectId)||!localPath(thread.cwd)||
     await identityOf(thread.cwd)!==identity||await identityOf(projectPath)!==identity)
    fail('identity_mismatch','原生会话与本地项目不匹配');
  if(report){
    const final=await membership();
    if(final.status!=='verified')return {status:final.status};
    if(await identityOf(projectPath)!==identity)fail('identity_mismatch','项目目录身份已变化');
  }
  return {status:'verified',projectId,threadId};
}

// Embedded controller entry point. current() supplies the active identity and the
// scoped tool registry on every use. Never pass this runtime to an MCP peer.
async function scopedToolHost({current,authorize,enforceReadOnly},allowFollowUp){
  if(typeof current!=='function'||typeof authorize!=='function')throw Error('需要活跃宿主和逐次授权');
  const {controllerThreadId,controllerTurnId,tools}=await current()??{};
  if(!valid(controllerThreadId)||!valid(controllerTurnId)||!tools)throw Error('需要活跃宿主的当前会话、轮次和工具表');
  const names=[...reads,'create_thread'];
  if(allowFollowUp)names.push('send_message_to_thread');
  async function snapshot(){
    const live=await current();
    if(!live?.tools||live.controllerThreadId!==controllerThreadId||live.controllerTurnId!==controllerTurnId)
      throw Error('桌面宿主连接或当前授权轮次已变化');
    return live.tools;
  }
  return {kind:'codex',controllerThreadId,controllerTurnId,authorize,enforceReadOnly,
    async current(){
      const registry=await snapshot();
      const tools=names.filter(name=>typeof registry[toolKey(name)]==='function')
        .map(name=>({namespace:'codex_app',name}));
      return {controllerThreadId,controllerTurnId,tools};
    },
    async call(name,args){
      const registry=await snapshot();
      if(!names.includes(name)||typeof registry[toolKey(name)]!=='function')throw Error('当前宿主未提供所需工具');
      return desktopToolResult(name,await registry[toolKey(name)](args));
    },
  };
}

export async function createDesktopToolRuntime(options){
  const {config,configDir}=options;
  const host=await scopedToolHost(options,true);
  return createDesktopWorkflowRuntime({host,config,configDir,readAfterSubmit:true});
}

// Same live registry, separate receiver policy. Never forward a workflow runtime.
export async function createDesktopToolRelayEndpoint(options){
  const {config,configDir}=options;
  const host=await scopedToolHost(options,false);
  return createRelayEndpoint({host,config,configDir});
}

// Install only on the controller's own trusted, ordered notification stream.
// Never attach a worker connection or forward notifications from tool arguments.
export function connectDesktopController({connection,controllerThreadId,tools,authorize,executeIsolated,config,configDir,openWindow,desktopReceiptSessions}){
  if(!valid(controllerThreadId)||!config?.stateHome||!tools||connection?.dead||
     ['on','off'].some(name=>typeof connection?.[name]!=='function'))
    throw Error('需要活动主控连接、工具表和独立状态目录');
  const seen=new Set();
  const writable=typeof authorize==='function'&&typeof executeIsolated==='function';
  let active,closed=false;
  function revoke(){
    const previous=active;
    active=undefined;
    previous?.abort.abort();
  }
  function close(){
    if(closed)return;
    closed=true;
    connection.off('notification',notify);
    connection.off('disconnect',close);
    revoke();
  }
  function notify(event){
    if(!event||typeof event!=='object')return;
    const {method,params}=event;
    if(closed||params?.threadId!==controllerThreadId)return;
    const turn=params.turn;
    if(method==='turn/started'){
      if(!valid(turn?.id)||turn.status!=='inProgress')return revoke();
      if(active?.id===turn.id)return;
      revoke();
      if(closed||seen.has(turn.id))return;
      seen.add(turn.id);
      active={id:turn.id,abort:new AbortController()};
    }else if(method==='turn/completed'){
      if(valid(turn?.id))seen.add(turn.id);
      if(!valid(turn?.id)||active?.id===turn.id)revoke();
    }else if(method==='thread/status/changed'){
      if(params.status?.type!=='active')revoke();
    }else if(['thread/closed','thread/archived','thread/deleted','thread/reverted',
              'thread/environment/disconnected','thread/project/updated'].includes(method))close();
  }
  connection.on('notification',notify);
  connection.on('disconnect',close);

  async function open({receiptTargets}={},selectReceipt){
    const turn=active;
    const isCurrent=()=>!!turn&&!closed&&!connection.dead&&active===turn&&!turn.abort.signal.aborted;
    function check(){
      if(!isCurrent())throw Error('主控没有有效的活动轮次，请等待新轮次并重新接入');
    }
    check();
    const context=Object.freeze({controllerThreadId,controllerTurnId:turn.id,signal:turn.abort.signal});
    // Only an embedding host can opt in. Never infer targets from an MCP request.
    let monitor;
    if(receiptTargets!==undefined||selectReceipt){
      let signal=context.signal;
      const registry={};
      const captured=new Map();
      function checkReads(){
        check();
        signal.throwIfAborted();
        for(const [key,read] of captured)if(tools[key]!==read)throw Error('桌面读取权限已变更');
      }
      for(const name of reads){
        const key=toolKey(name),read=tools[key];
        if(typeof read!=='function')throw Error('桌面宿主未提供只读工具');
        captured.set(key,read);
        registry[key]=async args=>{
          checkReads();
          const result=await read(args);
          checkReads();
          return result;
        };
      }
      if(selectReceipt){
        const grant=await selectReceipt(context);
        checkReads();
        if(grant?.controllerTurnId!==turn.id||!(grant.signal instanceof AbortSignal)||grant.signal.aborted)
          throw Error('回执未获当前轮次授权');
        signal=AbortSignal.any([context.signal,grant.signal]);
        receiptTargets=[grant.target];
      }
      const targets=structuredClone(receiptTargets);
      if(!Array.isArray(targets)||!targets.length||
         targets.some(row=>row?.conversationId!==controllerThreadId))
        throw Error('工作台回执必须属于当前主控会话');
      // Never give the Web workbench the workflow runtime's privileged client.
      monitor=await createMcpRuntime({config,configDir,openWindow,desktopReceiptSessions,
        receiptHost:{targets,tools:registry,signal}});
      // A caller may retain the old bridge after the turn. Drop the monitor
      // even then. Its own abort handler closes in-flight windows immediately.
      const dispose=()=>{
        const previous=monitor;
        monitor=undefined;
        void previous?.closeConsole().catch(()=>{});
      };
      if(!isCurrent()||signal.aborted)dispose();
      else signal.addEventListener('abort',dispose,{once:true});
      // The monitor-only entry never constructs a second, dispatch-capable workflow.
      if(selectReceipt){
        try{
          checkReads();
          const result=await monitor.callTool('open_console',{tab:'monitor'});
          checkReads();
          return result;
        }catch(error){
          signal.removeEventListener('abort',dispose);
          dispose();
          throw error;
        }
      }
      check();
    }
    function current(){
      check();
      const registry={};
      for(const name of reads){
        const key=toolKey(name);
        if(typeof tools[key]==='function')registry[key]=args=>{check();return tools[key](args)};
      }
      // The ordinary tool table never grants writes. Only the host's isolated
      // executor may perform a mutation, even if the raw tools are advertised.
      if(writable)for(const name of ['create_thread','send_message_to_thread']){
        registry[toolKey(name)]=args=>{check();return executeIsolated(name,args,context)};
      }
      return {controllerThreadId,controllerTurnId:turn.id,tools:registry};
    }
    const host=await scopedToolHost({current,authorize:async request=>{
      check();
      if(!writable)return {accepted:false};
      const decision=await authorize(request,context);
      check();
      return decision;
    }},true);
    const rt=await workflowRuntime({host,config,configDir,readAfterSubmit:true},details=>{
      check();
      if(!writable||!details.readOnly)return {allowed:false,reason:'仅允许具备宿主隔离保障的只读任务'};
      return {allowed:true,readOnly:true};
    },{authorize:typeof authorize==='function',executeIsolated:typeof executeIsolated==='function'});
    check();
    // Do not expose the full MCP runtime or allow a fallback to a CLI worker.
    return {async callTool(name,input){
      if(!input||typeof input!=='object'||![null,Object.prototype].includes(Object.getPrototypeOf(input)))
        throw Error('桌面主控参数必须是普通对象');
      let args;
      try{args=structuredClone(input)}
      catch(cause){throw Error('桌面主控参数无法复制',{cause})}
      if(name==='codex_desktop'&&args.action==='status'){
        if(isCurrent())try{
          const status=await rt.callTool(name,{action:'status'});
          if(isCurrent())return status;
        }catch(error){if(isCurrent())throw error}
        return {workflowHost:{binding:'unavailable'}};
      }
      check();
      if(name==='open_console'&&monitor)return monitor.callTool(name,args);
      if(args.conversationId!=null&&args.conversationId!==controllerThreadId)
        throw Error('主控会话不匹配');
      args.conversationId=controllerThreadId;
      if(name==='codex_worker_run'){
        if(!valid(args.runId)||!valid(args.nodeId)||args.dryRun||(args.mode??'ask')!=='ask')
          throw Error('仅允许已确认的桌面只读节点');
        const run=await getWorkflowRun(stateHome(config),args.runId,{conversationId:controllerThreadId});
        if(!run)throw Error('当前主控的工作流不存在');
        if(workflowDispatchPlacement(run,args.nodeId,'codex',args.dispatchConfirmed).location!=='desktop')
          throw Error('节点未选择桌面');
      }else if(name==='agent_orchestrate'&&args.action==='workflow_run'){
        if(!['preview','start','step','status','finish'].includes(args.runAction)||
           (['preview','start'].includes(args.runAction)&&args.visibility!=='desktop'))
          throw Error('请指定桌面工作流操作与可见性');
      }else if(!(name==='agent_orchestrate'&&args.action==='desktop_control'&&
                 ['status','takeover','release','open'].includes(args.operation))&&
               !(name==='codex_desktop'&&(args.action==='projects'||
                 (args.action==='task'&&valid(args.runId)&&valid(args.nodeId)&&valid(args.taskId)))))
        throw Error('该操作不属于桌面主控工作流');
      check();
      return rt.callTool(name,args);
    }};
  }
  return {open:options=>open(options),close,receiptTurn:()=>active?.abort.signal,openMonitor(selectReceipt){
    if(typeof selectReceipt!=='function')throw Error('需要宿主选择回执目标');
    return open({},selectReceipt);
  }};
}
