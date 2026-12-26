// Recognize explicit requests only. No source text is interpolated into tool arguments.
export const examples=['让 Claude 也独立出一版','让另外两个模型看看','帮我找一下方案漏洞','让 Codex 实现这个需求','帮我检查刚才的改动','按最省钱的方式完成'];
export function quickIntent(input){
  const raw=String(input??'').trim();
  if(!raw||/不要|不用|不必|禁止|无需|取消|别让|不想|先别|不允许|不需要|暂不|请勿|只读|只看不改|仅查看|只(?:由|用|让)?你|不调用|别调用|别找|不让|[？?]|[“”「」"\x60]|^(?:如果|例如|示例|解释|能否|怎么|为什么)/i.test(raw))return null;
  const t=raw.replace(/[ \t]/g,'').replace(/^请(?:你)?/,'');
  const match=/^(?:让|找|叫|邀请)(claude|codex|dsh|gemini)(?:也|再)?(?:背靠背|独立|单独)?(?:再|另)?(?:出|写|做|给)(?:一个|个|一版|一份|相同|同样|方案)/i.exec(t);
  const boundary='仅发送用户原始需求和必要材料，排除主控分析和其他答案。缺少原题先补充，无法只读则停止。';
  const make=(kind,title,detail)=>({kind,title,detail});
  if(match)return make('propose',match[1]+' · 独立方案','通过 dispatch_agent，agent='+match[1].toLowerCase()+'，slot=propose，readOnly=true，独立出一版。'+boundary);
  if(/^(?:让|找|邀请)(?:另外|另|其他)?[两二2]个模型(?:也|都)?(?:分别|独立|一起)?(?:看看|看一下|评估|出|写)/.test(t))
    return make('pair','双模型 · 独立对照','从已配置顾问中选两个不同且非主控的可用模型，分别并行 dispatch_agent，slot=propose，readOnly=true。'+boundary+'不足两个先说明，收齐后对照分歧。');
  if(/^(?:帮我|给我)?(?:找|挑|检查)(?:一下|出)?(?:这个|这份)?方案(?:的|中|中的)?(?:漏洞|问题|风险|不足)/.test(t))
    return make('critique','方案 · 挑刺','用已配置的审查代理 dispatch_agent，slot=review，readOnly=true。仅提供待审方案和用户约束，按影响列出风险、依据与修改建议。');
  if(/^(?:帮我|给我)?(?:检查|审查|审一下)(?:一下)?(?:刚才|刚刚|本次|暂存区)(?:的)?(?:改动|修改|变更|代码)/.test(t))
    return make('review','暂存区 · 独立审查','只审查当前项目 Git 暂存区。先核对范围并确认，再用 review_staged。没有暂存内容时停止。');
  if(/^让codex(?:来)?(?:实现|开发|完成)/i.test(t))
    return make('build','Codex · 隔离实现','先用 workflow_run 的 preview 核对开发岗位为 Codex、隔离工作树与审批规则，确认后启动。未匹配时先调整阵型。');
  if(/^按(?:照)?最(?:省钱|低成本)的?方式(?:完成|开发|实现)/.test(t))
    return make('cost','成本优先 · 推荐','用 workflow_run 的 preview 按成本偏好推荐已配置的开发模型，保留审批和审查。样本不足时说明，不自动换模。');
  return null;
}
export function intentMessage(plan,tool='agent_orchestrate'){
  return '【经纬协作 · '+plan.title+'】使用 '+tool+'。'+plan.detail+' 遵守已有路由和项目权限，不能执行时说明原因。';
}
