import {prepareDirectory,resolveNativeProject,verifyNativeThread} from '../../core/native-project.mjs';

export function desktopProjects(client) {
  return {
    ...(typeof client.registerProject==='function'?{register:args=>client.registerProject(args)}:{}),
    agent:'codex', manualStep:'请在 Codex 的项目列表中添加该文件夹，再刷新项目关联。',
    async listProjects() {
      const result=await client.call('list_projects',{});
      if (!Array.isArray(result?.projects)) throw Error('Desktop projects unavailable');
      return result.projects.filter(p=>p.hostId==='local' && p.projectKind==='local' && p.projectId && p.path)
        .map(p=>({id:p.projectId,path:p.path,label:p.label}));
    },
    async locate(id) {
      const seen=new Set(); let cursor;
      do {
        const data=await client.call('list_threads',{mode:'history',hostId:'local',limit:50,...(cursor?{cursor}:{})});
        if(!Array.isArray(data?.threads)) throw Error('Desktop history unavailable');
        const item=data.threads.find(t=>t.kind==='codex' && t.hostId==='local' && t.id===id);
        if (item) return {id,projectId:item.projectId};
        cursor=data.nextCursor;
        if (!cursor || seen.has(cursor)) return null;
        seen.add(cursor);
      } while(seen.size<100);
      return null;
    }
  };
}

export async function desktopProjectAction(client,args,{root,home}={}) {
  const adapter=desktopProjects(client);
  if (args.action==='projects') return {projects:await adapter.listProjects(),canRegister:!!(home&&root&&adapter.register)};
  if (args.action==='project_prepare') {
    if (!root) throw Error('Desktop project root not configured');
    const folder=await prepareDirectory(root,args.folderName);
    return {...await resolveNativeProject(adapter,{...folder,home,register:!!(home&&adapter.register)}),created:folder.created};
  }
  if (!['project_verify','project_link'].includes(args.action)) throw Error('Unknown project action');
  const target={path:args.projectPath,projectId:args.projectId,threadId:args.threadId};
  return args.action==='project_verify'?verifyNativeThread(adapter,target):resolveNativeProject(adapter,target);
}
