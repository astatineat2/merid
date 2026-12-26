import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {withLedger, registerBudgetOperations} from '../../hosts/budget-control.mjs';

const site=async t=>{
  const root=await mkdtemp(join(tmpdir(),'warp-bill-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:80}));
  const telemetryHome=join(root,'telemetry');
  await mkdir(join(telemetryHome,'.cc-switch'),{recursive:true});
  const sourceFile=join(telemetryHome,'.cc-switch','cc-switch.db');
  const db=new DatabaseSync(sourceFile);
  try{
    db.exec("CREATE TABLE proxy_request_logs(request_id TEXT COLLATE NOCASE,total_cost_usd,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,created_at,model,request_model,cost_multiplier,pricing_model)");
    for(const id of ['Bill-ONE','bill-two','bill-three','bill-four'])
      db.prepare("INSERT INTO proxy_request_logs VALUES (?,'0.211',7,8,11,13,1000,'demo','demo',1,'base')").run(id);
  }finally{db.close();}
  const instance=(name,project='@default')=>{
    const home=join(root,name);
    withLedger(home,book=>{
      book.configure(project,{mode:'strict',basis:'cc_usd',limit:2});
      assert.ok(book.reserve({project,requestId:name+'-request',model:'demo',bound:1}).ok);
    });
    return {home,config:{telemetryHome},requestId:name+'-request'};
  };
  return {root,telemetryHome,sourceFile,instance};
};

function pay(rt, billId='Bill-ONE', extra={}, repoPath){
  const handlers=new Map();
  registerBudgetOperations(rt,(key,_fields,fn)=>handlers.set(key,fn));
  return handlers.get('budget_reconcile')({repoPath,acknowledged:true,
    bill:{kind:'actual',basis:'cc_usd',source:'cc-switch',requestId:rt.requestId,billId,...extra}});
}

const inspect=({home})=>withLedger(home,book=>book.snapshot('@default'));
const issue=(rt,sql)=>{const db=new DatabaseSync(join(rt.home,'budget-ledger.sqlite'));try{db.exec(sql);}finally{db.close();}};

test('a writer holding an exclusive rollback lock prevents stale reads, then releases for retry',async t=>{
  const {sourceFile,instance}=await site(t);
  const rt=instance('locked'),writer=new DatabaseSync(sourceFile);
  try{
    writer.exec("BEGIN EXCLUSIVE; UPDATE proxy_request_logs SET total_cost_usd='0.42'");
    await assert.rejects(pay(rt),/bill_ownership_unavailable/);
    writer.exec('COMMIT');
  }finally{writer.close();}
  assert.equal((await pay(rt)).settled,.42);
});

test('a closed WAL source without sidecars is left untouched',async t=>{
  const {sourceFile,telemetryHome,instance}=await site(t);
  const db=new DatabaseSync(sourceFile);
  try{db.exec('PRAGMA journal_mode=WAL');}finally{db.close();}
  await assert.rejects(pay(instance('closed')),/bill_ownership_unavailable/);
  assert.deepEqual(await readdir(join(telemetryHome,'.cc-switch')),['cc-switch.db']);
});

test('shared ownership survives reopening, canonicalizes aliases, and rejects renamed bill sources',async t=>{
  const {root,telemetryHome,sourceFile,instance}=await site(t);
  const first=instance('first'),second=instance('second'),third=instance('third');
  const original=await readFile(sourceFile);
  const confirmed=await pay(first);
  assert.equal(confirmed.settled,.211);
  assert.equal(confirmed.history.at(-1).usage.cacheRead,11);
  await assert.rejects(pay(first),/duplicate_bill/);
  const alias=join(root,'alias');
  await mkdir(alias);
  await symlink(join(telemetryHome,'.cc-switch'),join(alias,'.cc-switch'),'junction');
  second.config.telemetryHome=alias;
  await assert.rejects(pay(second,'bill-one',{source:'manual',amount:.001}),/duplicate_bill/);
  await assert.rejects(pay(third,'Bill-ONE',{source:'another-name',amount:.001}),/duplicate_bill/);
  assert.equal(inspect(second).settled,0);
  assert.equal(inspect(third).settled,0);
  assert.deepEqual(await readFile(sourceFile),original);
  assert.deepEqual(await readdir(join(telemetryHome,'.cc-switch')),['cc-switch.db']);
  const ownership=join(telemetryHome,'.warp-bill-ownership');
  const names=await readdir(ownership);
  assert.equal(names.length,1);
  assert.match(names[0],/^[a-f\d]{64}\.sqlite$/);
  const digestFile=await readFile(join(ownership,names[0]));
  for(const raw of ['Bill-ONE',first.requestId,first.home])assert.equal(digestFile.includes(raw),false);
});

test('truly manual bills stay local and unrelated CC sources have independent index files',async t=>{
  const first=await site(t),other=await site(t);
  const isolated=join(first.root,'isolated');
  const a=first.instance('a'),b=first.instance('b'),c=other.instance('a');
  for(const rt of [a,b,c])rt.config.billOwnershipHome=isolated;
  await pay(a,'local-manual',{source:'manual',amount:.09});
  await pay(b,'local-manual',{source:'manual',amount:.15});
  await assert.rejects(readdir(isolated),{code:'ENOENT'});
  const d=first.instance('d');d.config.billOwnershipHome=isolated;
  assert.equal((await pay(d)).settled,.211);
  assert.equal((await pay(c)).settled,.211);
  assert.equal((await readdir(isolated)).length,2);
});

test('manual entry remains available before CC proxy logging is installed',async t=>{
  const {sourceFile,instance}=await site(t);
  const db=new DatabaseSync(sourceFile);
  try{db.exec('DROP TABLE proxy_request_logs');}finally{db.close();}
  const local=instance('local');
  assert.equal((await pay(local,'manual-bill',{source:'manual',amount:.4})).settled,.4);
  const explicit=instance('explicit');
  await assert.rejects(pay(explicit,'manual-bill'),/未找到/);
});

test('SQLite failure rolls back ownership and settlement, and unavailable storage fails closed',async t=>{
  const {root,telemetryHome,instance}=await site(t);
  const a=instance('a'),b=instance('b');
  issue(a,"CREATE TRIGGER fail_payment BEFORE INSERT ON history WHEN NEW.kind='actual' BEGIN SELECT RAISE(ABORT,'test_failure'); END;");
  await assert.rejects(pay(a),/test_failure|bill_ownership_unavailable/);
  assert.equal(inspect(a).requests[0].billId,null);
  assert.equal(inspect(a).settled,0);
  assert.equal((await pay(b)).settled,.211);
  await assert.rejects(pay(a),/duplicate_bill/);
  const c=instance('c');
  const blocked=join(root,'blocked');
  await writeFile(blocked,'not a directory');
  c.config.billOwnershipHome=blocked;
  await assert.rejects(pay(c,'bill-two',{source:'manual',amount:.5}),/bill_ownership_unavailable/);
  assert.equal(inspect(c).requests[0].actual,null);
  c.config.billOwnershipHome=join(telemetryHome,'.cc-switch','must-not-create');
  await assert.rejects(pay(c,'bill-two'),/bill_ownership_unavailable/);
  assert.deepEqual(await readdir(join(telemetryHome,'.cc-switch')),['cc-switch.db']);
  delete c.config.billOwnershipHome;
  assert.equal((await pay(c,'bill-two')).settled,.211);
});

test('invalid settlement does not claim a bill and linking an existing exact charge claims it',async t=>{
  const {instance}=await site(t);
  const a=instance('a'),b=instance('b');
  await assert.rejects(pay(a,'Bill-ONE',{requestId:'absent'}),/项目/);
  withLedger(a.home,book=>assert.ok(book.reconcile({requestId:a.requestId,kind:'actual',amount:.5}).ok));
  await assert.rejects(pay(a),/already_actual/);
  withLedger(b.home,book=>assert.ok(book.reconcile({requestId:b.requestId,kind:'actual',amount:.211}).ok));
  assert.equal((await pay(b)).history.at(-1).kind,'bill_link');
  await assert.rejects(pay(a),/already_actual|duplicate_bill/);
  assert.equal(inspect(a).requests[0].billId,null);
});

test('first verified use backfills CC-confirmed receipts in that legacy ledger',async t=>{
  const {instance}=await site(t);
  const a=instance('legacy'),b=instance('newer');
  withLedger(a.home,book=>assert.ok(book.reconcile({requestId:a.requestId,kind:'actual',amount:.211,
    billId:'Bill-ONE',usage:{basis:'cc_usd',source:'cc-switch'}}).ok));
  await assert.rejects(pay(a),/duplicate_bill/);
  await assert.rejects(pay(b),/duplicate_bill/);
  assert.equal(inspect(a).settled,.211);
  assert.equal(inspect(b).settled,0);
});

test('a ledger in WAL mode fails closed before any shared or local write',async t=>{
  const {instance}=await site(t);
  const a=instance('a'),b=instance('b');
  issue(a,'PRAGMA journal_mode = WAL');
  await assert.rejects(pay(a),/bill_ownership_unavailable/);
  assert.equal(inspect(a).settled,0);
  assert.equal((await pay(b)).settled,.211);
});

test('parallel independent Node processes commit one settlement for the same receipt', {timeout:20000},async t=>{
  const {instance}=await site(t);
  const a=instance('a'),b=instance('b');
  const source="const m=await import("+JSON.stringify(new URL('../../hosts/budget-control.mjs',import.meta.url).href)+");"+
    "const input=JSON.parse(process.argv[1]);let pay;m.registerBudgetOperations(input,(key,_fields,fn)=>{if(key==='budget_reconcile')pay=fn});"+
    "process.send('ready');process.once('message',async()=>{let result;try{const s=await pay({acknowledged:true,"+
    "bill:{requestId:input.requestId,billId:'Bill-ONE',source:'cc-switch',kind:'actual',basis:'cc_usd'}});"+
    "result=s.settled;}catch(e){result=e.message;}process.send(result,()=>process.disconnect());});";
  const children=[a,b].map(rt=>{
    const child=spawn(process.execPath,['--input-type=module','--eval',source,JSON.stringify(rt)],
      {stdio:['ignore','ignore','inherit','ipc'],windowsHide:true});
    t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();});
    const exit=once(child,'exit');
    const message=()=>Promise.race([once(child,'message'),exit.then(code=>assert.fail('worker exited before message '+code))]);
    return {child,exit,message,ready:message()};
  });
  await Promise.all(children.map(async c=>assert.equal((await c.ready)[0],'ready')));
  const messages=children.map(c=>c.message());
  for(const {child} of children)child.send('confirm');
  const settled=(await Promise.all(messages)).map(([result])=>result);
  assert.equal(settled.filter(value=>value===.211).length,1);
  assert.equal(settled.filter(value=>value==='duplicate_bill').length,1);
  assert.deepEqual(await Promise.all(children.map(c=>c.exit)),[[0,null],[0,null]]);
  assert.equal(inspect(a).settled+inspect(b).settled,.211);
});
