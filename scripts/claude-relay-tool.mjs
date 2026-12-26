// Private stdio companion to launchClaudeRelay. No caller-supplied task fields.
import {createInterface} from 'node:readline';
import {createConnection} from 'node:net';

const pipe=process.argv[2];
if(!/^\\\\\.\\pipe\\warp-claude-[0-9a-f-]{36}$/.test(pipe))throw Error('需要本次专用启动入口');
const operation=process.argv[3];
if(!['submit','status'].includes(operation))throw Error('无效的转交操作');
let used=false;
async function submit(){
  const peer=createConnection(pipe);
  peer.setTimeout(115000,()=>peer.destroy(Error('等待超时，请核对原转交')));
  peer.setEncoding('utf8');
  peer.write(process.env.WARP_RELAY_BINDING+':'+process.ppid);
  let result='';
  for await(const chunk of peer)result+=chunk;
  if(!result)throw Error('未收到转交状态，请核对原任务');
  return JSON.parse(result);
}
for await(const line of createInterface({input:process.stdin})){
  const {id,method,params}=JSON.parse(line);
  if(id===undefined)continue;
  const response={jsonrpc:'2.0',id};
  if(method==='initialize')response.result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},
    serverInfo:{name:'warp_relay',version:'1'}};
  else if(method==='tools/list')response.result={tools:[{name:operation,
    description:operation==='status'?'Read the original relay result only. No submission.':'Queue only the preselected request. Does not authorize desktop execution.',
    inputSchema:{type:'object',properties:{},additionalProperties:false}}]};
  else if(method==='tools/call'&&params.name===operation&&!used&&!Object.keys(params.arguments??{}).length){
    used=true;
    try{
      const row=await submit();
      response.result={isError:!!row.error,content:[{type:'text',text:JSON.stringify(row)}]};
    }catch{response.error={code:-32603,message:'转交结果不明，请核对原任务'};}
  }else if(method==='ping')response.result={};
  else response.error={code:-32601,message:'不支持的操作或已提交'};
  console.log(JSON.stringify(response));
}
