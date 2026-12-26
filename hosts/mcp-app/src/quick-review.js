export function mountQuickReview({api,$,node,button,project,busy,confirmChoice,changed=()=>{}}){
  const panel=$('reviewPanel'),open=$('quickReview');
  let version=0;
  const reset=()=>{++version;panel.hidden=true;panel.replaceChildren();open.disabled=false};
  const label=a=>({codex:'Codex',dsh:'DSH',gemini:'Antigravity',claude:'Claude',host:'主控'}[a]||a||'未知');
  function fields(pairs){
    const dl=node('dl');
    for(const [key,value] of pairs)dl.append(node('dt',key),node('dd',value||'未知'));
    return dl;
  }
  function receipt(r,historical=false){
    const box=node('article'),title=node('h3',(historical?'本版本上次审查 · ':'')+
      (r.passed?'审查通过':r.pendingReview?'待核实':'未通过'));
    title.className=r.passed?'accepted':'warn';
    box.append(title,node('p',r.reason),fields([
      ['开发岗位（配置）',label(r.builderAgent)],['审查代理',label(r.agent)+' · '+(r.observedReviewModel||((r.model||'未知')+'（配置）'))],
      ...(r.at?[['回执时间',new Date(r.at).toLocaleString('zh-CN')]]:[]),
      ['基线树',r.baseTreeHash],['暂存树',r.treeHash],['审查任务',r.jobId||'未取得编号'],
      ['测试证据',r.testEvidence==='not_run'?'仅审查补丁，未运行测试':'未提供']
    ]));
    if(r.configuredModel&&r.observedReviewModel&&r.configuredModel!==r.observedReviewModel)
      box.append(node('small','实际回报的型号与配置不同。配置型号为 '+r.configuredModel));
    if(r.summary)box.append(node('p',r.summary));
    for(const f of r.findings??[])if(typeof f?.message==='string')box.append(node('p',(f.severity||'建议')+' · '+f.message));
    box.append(node('small',r.pendingReview?'请先核实原任务，勿重复派发。':'仅适用于上述基线与暂存版本。提交前请另行核对测试结果。'));
    panel.append(box);
  }
  function header(title){
    const h=node('header');
    h.append(node('h2',title),button('收起',reset));
    panel.replaceChildren(h);panel.hidden=false;
  }
  async function request(snapshot){
    const id=++version,repoPath=project();
    const current=()=>id===version&&project()===repoPath;
    header('独立审查 · Git 暂存区');
    if(!repoPath||busy()){
      panel.append(node('p',!repoPath?'请先在顶部选择已绑定的 Git 项目。':'请先保存工作流或撤销改动，再重新预览。'));return;
    }
    open.disabled=true;
    panel.append(node('p',snapshot?'正在审查。收起面板不会取消任务。':'正在核对暂存版本和已保存的分工…'));
    try{
      let r=await api('quick_review',{repoPath,...(snapshot?{previewId:snapshot.previewId,acknowledged:true}:{})});
      if(current()&&snapshot)changed();
      let dispatched=Boolean(snapshot);
      while(current()&&r.status==='running'){
        dispatched=true;
        header('独立审查 · 进行中');
        panel.append(node('p',repoPath),node('small','本机任务 '+r.jobId+' · 收起后可在本项目重新查看进度。'));
        await new Promise(resolve=>setTimeout(resolve,1500));
        if(!current())return;
        r=await api('quick_review_status',{repoPath,jobId:r.jobId});
      }
      if(!current())return;
      header('独立审查 · Git 暂存区');
      panel.append(node('small',repoPath));
      if(dispatched||r.type==='review_receipt'||r.status==='blocked'){
        changed();
        if(r.type==='review_receipt')receipt(r);
        else panel.append(node('p',r.reason||'未确认审查结果，请核对原任务。'));
        if(r.orphan)panel.append(button('核对原任务后解除占用',async()=>{
          const choice=await confirmChoice('确认原审查已结束？','请先在宿主核对原任务已结束。此操作只归档未确认记录，不会发起审查。','已核对，解除占用');
          if(!current()||choice!=='discard')return;
          try{
            const result=await api('quick_review',{repoPath,jobId:r.orphan,acknowledged:true});
            if(current()){header('独立审查');panel.append(node('p',result.reason));changed()}
          }catch(e){if(current())panel.append(node('p',e.message))}
        }));
        return;
      }
      panel.append(fields([['暂存范围',r.totalFiles+' 个文件 · '+r.effectiveLines+' 行有效改动'],
        ['暂存树',r.treeHash],['开发岗位（配置）',label(r.builderAgent)],['主审',label(r.agent)+' · '+r.model]]));
      panel.append(node('small','开发岗位取自阵型，无法证明实际作者。默认排除构建产物、锁文件和测试，受保护路径例外。'));
      if(r.previous)receipt(r.previous,true);
      const footer=node('footer'),go=button(r.previous?'确认重新审查':'确认只读审查',()=>request(r));
      go.className='primary';
      footer.append(node('small',r.demo?'样例项目 · 本次只模拟回执，不会调用真实模型。':'主审会收到过滤后的暂存补丁，可能读取仓库并产生费用。不会提交代码。'),go);
      panel.append(footer);
    }catch(e){
      if(current()){
        header('独立审查');
        panel.append(node('p',e.message||'暂时无法完成审查。'));
        if(snapshot)panel.append(node('small','如连接中断，请重新打开预览核对回执，勿直接重发。'));
      }
    }finally{if(current())open.disabled=false}
  }
  open.onclick=()=>request(null);
  async function history(jobId){
    if(open.disabled)return;
    const id=++version,repoPath=project();
    header('上次独立审查 · 历史记录');
    panel.append(node('small','仅读取原任务，不代表当前暂存区。'));
    try{
      const r=await api('quick_review_status',{repoPath,jobId});
      if(id!==version||project()!==repoPath)return;
      if(r.type==='review_receipt')receipt(r);
      else panel.append(node('p',r.status==='running'?'审查仍在进行，可点击独立审查查看实时进度。':r.reason||'结果未知，请核对原任务。'));
    }catch(e){if(id===version)panel.append(node('p',e.message))}
  }
  return {reset,history};
}
