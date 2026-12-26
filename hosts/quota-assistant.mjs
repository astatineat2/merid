import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {open} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
const fail=reason=>{throw Object.assign(Error(reason),{reason})};
const schtasksBin=()=>join(process.env.SystemRoot||join(process.env.SystemDrive||'C:','Windows'),'System32','schtasks.exe');
async function load(result){
  const f=await open(result,'r');
  try{
    const b=Buffer.alloc(16385);
    const {bytesRead}=await f.read(b);
    if(bytesRead>=b.length)return;
    return JSON.parse(b.toString('utf8',0,bytesRead));
  }catch{return}finally{await f.close()}
}
export async function readSecondary(identity,{enabled,taskName,resultPath,now=Date.now,read,sleep=delay,trigger}={}){
  const hasRead=typeof read==='function',hasTrigger=typeof trigger==='function';
  if(hasRead!==hasTrigger)fail('unconfigured');
  if(!hasRead){
    if(enabled!==true||typeof taskName!=='string'||!taskName.trim()||typeof resultPath!=='string'||!resultPath.trim())fail('unconfigured');
    read=()=>load(resultPath);
    trigger=()=>promisify(execFile)(schtasksBin(),['/Run','/TN',taskName],{timeout:5000,windowsHide:true});
  }
  const start=now();
  try{await trigger()}catch{fail('helper')}
  for(let i=0;i<100&&now()-start<41000;i++){
    await sleep(400);
    const d=await read().catch(()=>null);
    if(!Number.isSafeInteger(d?.at)||d.at<start||d.at>now())continue;
    if(d.error)fail(['other','agySignIn','agyTimeout','format'].includes(d.error)?d.error:'network');
    if(!/^[a-f0-9]{64}$/.test(d.identity)||identity&&identity!==d.identity)fail('other');
    if(!Array.isArray(d.groups)||!d.groups.length||d.groups.length>6)fail('format');
    return {identity:d.identity,groups:d.groups};
  }
  fail('agyTimeout');
}
