import {open,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
const valid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export class TurnEvidence {
  constructor(root=join(homedir(),'.codex','sessions'),{now=Date.now}={}){this.root=root; this.now=now; this.reads=new Map(); this.hits=new Map(); this.misses=new Map(); this.cache=new Map();}
  async locate(id){
    if(!valid.test(id)) return null;
    if(this.hits.has(id)) return this.hits.get(id);
    if(this.now()<(this.misses.get(id)??-Infinity)) return null;
    const dirs=[this.root];
    while(dirs.length){const dir=dirs.pop(); let rows;
      try {rows=await readdir(dir,{withFileTypes:true});}catch(e){if(e.code==='ENOENT')continue; throw e;}
      for(const row of rows){const path=join(dir,row.name); if(row.isDirectory()) dirs.push(path);
        else if(row.isFile()&&(row.name===id+'.jsonl'||row.name.endsWith('-'+id+'.jsonl'))){this.hits.set(id,path); this.misses.delete(id); return path;}}
    }
    this.misses.set(id,this.now()+10000); return null;
  }
  async read(id,turnId){
    // Concurrent pollers share a cursor, but never advance it concurrently.
    const prior=this.reads.get(id)??Promise.resolve();
    const current=prior.catch(()=>{}).then(()=>this.readOnce(id,turnId));this.reads.set(id,current);
    try{return await current;}finally{if(this.reads.get(id)===current)this.reads.delete(id);}
  }
  async readOnce(id,turnId){
    const path=await this.locate(id); if(!path)return null;
    let f; try{f=await open(path,'r');}catch(e){if(e.code!=='ENOENT')throw e;this.hits.delete(id);this.cache.delete(path);return null;}
    try{const s=await f.stat(), key=`${s.dev}/${s.ino}/${s.birthtimeMs}`;
      let c=this.cache.get(path); if(!c||c.key!==key||s.size<c.offset)c={key,offset:0,turns:new Map()};
      // Commit offsets at newlines only: no split UTF-8, no cached partial private messages.
      let offset=c.offset, parts=[];const buf=Buffer.alloc(65536);
      while(offset<s.size){const {bytesRead:n}=await f.read(buf,0,Math.min(buf.length,s.size-offset),offset); if(!n)break;
        let start=0; for(let j=0;j<n;j++)if(buf[j]===10){parts.push(buf.subarray(start,j));
          const line=Buffer.concat(parts).toString('utf8'); parts=[]; c.offset=offset+j+1; start=j+1;
          if(!/"(?:session_meta|turn_context)"/.test(line))continue;
          let r; try{r=JSON.parse(line);}catch{continue;}const p=r?.payload;
          if(r?.type==='session_meta')c.id=p?.id;
          if(r?.type==='turn_context'&&typeof p?.turn_id==='string'){
            const v={turnId:p.turn_id,model:p.model,effort:p.effort??null,timestamp:r.timestamp,source:'local-turn-context'};
            c.turns.set(v.turnId,v); c.latest=v;
          }
        } if(start<n)parts.push(Buffer.from(buf.subarray(start,n)));offset+=n;
      }
      this.cache.set(path,c); return c.id===id?structuredClone((turnId?c.turns.get(turnId):c.latest)??null):null;
    }finally{await f.close();}
  }
}
