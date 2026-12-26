import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {releaseWatch} from '../../core/release-watch.mjs';
import stamp from '../../core/build.json' with {type:'json'};

async function pair(){
 const home=await mkdtemp(join(tmpdir(),'refresh-')),root=join(home,'app');
 await mkdir(join(root,'core'),{recursive:true});
 await writeFile(join(root,'core/build.json'),JSON.stringify(stamp));
 await writeFile(join(home,'版本.json'),JSON.stringify(stamp));
 const make=(probe=false)=>releaseWatch({home,root,probe});
 const panel=(entry='web')=>({view:randomUUID(),entry,refreshable:true,panel:stamp,draft:false,checked:true});
 return {home,make,a:make(),b:make(),x:panel(),y:panel('codex'),panel};
}
test('refresh targets only the named view across two services',async()=>{
 const {a,b,x,y,panel}=await pair(),z=panel('codex');
 const target=await b.check(y);await b.check(z);
 const request=target.instance+'_'+y.view;
 const {sent}=await a.check({...x,request});
 assert.deepEqual(sent.targets,[request]);
 assert.deepEqual(await a.poll(y.view),[]);
 assert.deepEqual(await b.poll(z.view),[]);
 const [{id,kind,until}]=await b.poll(y.view);
 assert.equal(id,sent.id);assert.equal(kind,'reload');
 await b.check({...y,draft:true,replies:[{id,state:'held',until,secret:'ignored'}]});
 const reply=(await a.check(x)).rows.find(r=>r.view===y.view);
 assert.deepEqual(reply.replies,[{id,state:'held',until}]);
 assert.equal(reply.draft,true);
});
test('recheck skips probes, expired and legacy views, never requests reload',async()=>{
 const {home,a,b,x,y,make,panel}=await pair();
 await make(true).check(panel());
 await b.check({...panel(),refreshable:false});
 const old=panel(),{instance}=await b.check(old);
 const file=join(home,'release-status',instance+'_'+old.view+'.json');
 const raw=JSON.parse(await readFile(file));raw.at-=121000;
 await writeFile(file,JSON.stringify(raw));
 await b.check(y);
 assert.deepEqual((await a.check({...x,request:'all'})).sent.targets,[instance+'_'+y.view]);
 assert.equal((await b.poll(y.view))[0].kind,'check');
 await assert.rejects(a.check({...x,request:instance+'_'+old.view}));
 await assert.rejects(a.check({...x,request:'../outside'}));
 await assert.rejects(a.poll('../outside'));
});
test('expired, unknown and nonmatching tickets cannot refresh a view',async()=>{
 const {home,b,y}=await pair(),{instance}=await b.check(y);
 for(const [kind,time] of [['reload',-1],['reload',300000],['command',5000]]){
   await writeFile(join(home,'release-status',[instance,y.view,kind,randomUUID(),Date.now()+time].join('_')+'.req'),'');
 }
 assert.deepEqual(await b.poll(y.view),[]);
});
