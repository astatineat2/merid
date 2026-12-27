import {App,applyDocumentTheme,applyHostStyleVariables} from '@modelcontextprotocol/ext-apps';
import {boot} from './app.js';
import {limitRequests} from './limit.js';
import {copyChatCommand} from './ui.js';

const app=new App({name:'经纬 · Merid',version:'1.0.0'});
async function call(name,args){
  const r=await app.callServerTool({name,arguments:args});
  if(r.isError)throw Error(r.structuredContent?.error??r.content?.[0]?.text??'面板请求失败');
  return r.structuredContent;
}
function applyContext(ctx){
  if(ctx?.theme)applyDocumentTheme(ctx.theme);
  if(ctx?.styles?.variables)applyHostStyleVariables(ctx.styles.variables);
  return ctx;
}
const canSendMessage=()=>Boolean(app.getHostCapabilities()?.message);
boot({
  mode:'mcp',connect:()=>app.connect(),request:limitRequests(call,2),
  poll:limitRequests(args=>call('app_console_action',args),1),
  canSendMessage,async sendMessage(text,api){
    if(!canSendMessage())return copyChatCommand(text,api);
    const r=await app.sendMessage({role:'user',content:[{type:'text',text}]});
    if(r.isError)throw Error('宿主未接受消息');
  },
  getHostContext:()=>applyContext(app.getHostContext()),
  onHostContextChanged:fn=>{app.onhostcontextchanged=ctx=>fn(applyContext(ctx))},
  onToolInput:fn=>{app.ontoolinput=fn},onToolResult:fn=>{app.ontoolresult=fn},
});
