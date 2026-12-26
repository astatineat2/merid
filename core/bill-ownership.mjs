import {createHash} from 'node:crypto';
import {closeSync,openSync,readSync,lstatSync,mkdirSync,realpathSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,resolve,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const digest=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const filesystemKey=path=>process.platform==='win32'?path.toLowerCase():path;
const localPath=path=>typeof path==='string'&&path.trim()&&!path.includes('\0')&&
  !(process.platform==='win32'&&resolve(path).startsWith('\\\\'));
const isDigest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const unavailable=cause=>Object.assign(Error('bill_ownership_unavailable',{cause}),{code:'bill_ownership_unavailable'});
const fileInfo=path=>lstatSync(path,{throwIfNoEntry:false});

function canonicalSource(home){
  if(!localPath(home))throw unavailable();
  let file;
  try{file=realpathSync.native(join(home,'.cc-switch','cc-switch.db'));}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
  const info=fileInfo(file),directory=dirname(file);
  if(!localPath(file)||!info?.isFile()||info.nlink!==1||
    filesystemKey(basename(directory))!=='.cc-switch'||filesystemKey(basename(file))!=='cc-switch.db')throw unavailable();
  return {file,home:dirname(directory),source:digest('cc-switch-v1',filesystemKey(file))};
}

function withCcSource(file,fn){
  const wal=fileInfo(file+'-wal'),shm=wal&&fileInfo(file+'-shm');
  if(wal&&(!wal.isFile()||!shm?.isFile()))throw unavailable();
  // Keep SQLite locking even for a live rollback journal. Do not open a
  // dormant WAL database if that could recreate its missing sidecars.
  if(!wal){
    const fd=openSync(file,'r'),format=Buffer.alloc(2);
    try{
      if(readSync(fd,format,0,2,18)!==2||format[0]!==1||format[1]!==1)throw unavailable();
    }finally{closeSync(fd);}
  }
  const db=new DatabaseSync(file,{readOnly:true,timeout:1000});
  try{return fn(db);}finally{db.close();}
}

function ccRows(db,billId){
  return db.prepare("SELECT request_id,total_cost_usd,input_tokens,output_tokens,cache_read_tokens,"+
    "cache_creation_tokens,created_at,model,request_model,cost_multiplier,pricing_model "+
    "FROM proxy_request_logs WHERE request_id=? LIMIT 2").all(billId);
}

export function resolveBillReceipt(telemetryHome,billId,ownershipHome){
  try{
    const source=canonicalSource(telemetryHome);
    if(!source)return null;
    const rows=withCcSource(source.file,db=>{
      if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='proxy_request_logs'").get())return [];
      return ccRows(db,billId);
    });
    if(!rows.length)return null;
    const [r]=rows;
    if(rows.length!==1||typeof r.request_id!=='string'||!r.request_id.trim()||r.request_id.includes('\0')||
      !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(String(r.total_cost_usd))||!Number.isFinite(+r.total_cost_usd))throw unavailable();
    return {billId:r.request_id,amount:+r.total_cost_usd,ownership:{...source,ownershipHome},
      usage:{source:'cc-switch',basis:'cc_usd',at:r.created_at*1000,model:r.model,requestModel:r.request_model,
        input:r.input_tokens,output:r.output_tokens,cacheRead:r.cache_read_tokens,cacheWrite:r.cache_creation_tokens,
        multiplier:r.cost_multiplier,pricingModel:r.pricing_model,priceVersion:null}};
  }catch(error){throw unavailable(error);}
}

// Resolve existing ancestors before mkdir, including junctions in host configuration.
function physicalDirectory(path){
  try{return realpathSync.native(path);}
  catch(e){if(e.code!=='ENOENT'||dirname(path)===path)throw e;}
  return join(physicalDirectory(dirname(path)),basename(path));
}

function indexFile(ownership){
  const requested=ownership.ownershipHome??join(ownership.home,'.warp-bill-ownership');
  if(!isDigest(ownership.source)||!localPath(requested)||!isAbsolute(requested))throw unavailable();
  const path=physicalDirectory(resolve(requested));
  if(!localPath(path)||filesystemKey(path).split(sep).includes('.cc-switch'))throw unavailable();
  mkdirSync(path,{recursive:true,mode:0o700});
  const file=join(path,ownership.source+'.sqlite'),info=fileInfo(file);
  if(info&&(!info.isFile()||info.nlink!==1))throw unavailable();
  return file;
}

export function withBillOwnership(db,ownership,fn){
  try{
    db.prepare('ATTACH DATABASE ? AS bill_owner').run(indexFile(ownership));
    try{return fn();}finally{db.exec('DETACH DATABASE bill_owner');}
  }catch(error){throw unavailable(error);}
}

export function initBillClaims(db,ownership,ledgerId){
  // A super-journal covers both files only in rollback journal modes with sync.
  for(const schema of ['main','bill_owner']){
    const {journal_mode}=db.prepare('PRAGMA '+schema+'.journal_mode').get();
    const {synchronous}=db.prepare('PRAGMA '+schema+'.synchronous').get();
    if(!['delete','truncate','persist'].includes(journal_mode)||synchronous<2)throw unavailable();
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS bill_owner.receipts (bill TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS bill_owner.imports (ledger TEXT PRIMARY KEY) STRICT;
  `);
  const claim=db.prepare('INSERT INTO bill_owner.receipts VALUES (?) ON CONFLICT(bill) DO NOTHING');
  const claimBill=billId=>claim.run(digest('receipt-v1',billId)).changes===1;
  // Each index backfills a ledger's pre-index receipts on first verified use.
  const imported=db.prepare('INSERT INTO bill_owner.imports VALUES (?) ON CONFLICT(ledger) DO NOTHING')
    .run(digest('budget-ledger-v1',filesystemKey(realpathSync.native(ledgerId))));
  if(imported.changes){
    const legacy=db.prepare(`SELECT DISTINCT r.billId FROM main.requests r JOIN main.history h
      ON json_extract(h.data,'$.requestId')=r.requestId AND json_extract(h.data,'$.billId')=r.billId
      WHERE r.actual IS NOT NULL AND r.billId IS NOT NULL AND r.basis='cc_usd'
      AND h.kind IN ('actual','bill_link') AND json_extract(h.data,'$.usage.source')='cc-switch'
      AND (json_extract(h.data,'$.billSource') IS NULL OR json_extract(h.data,'$.billSource')=?)`)
      .all(ownership.source);
    if(legacy.length)withCcSource(ownership.file,source=>{
      for(const {billId} of legacy){
        const rows=ccRows(source,billId);
        if(rows.length>1)throw unavailable();
        claimBill(rows[0]?.request_id??billId);
      }
    });
  }
  return claimBill;
}
