import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseAddress } from './peer-address.js';
export interface HumanProfile { fullName:string|null; name:string|null; surname:string|null }
export interface HumanProfileInput { fullName?:unknown; name?:unknown; surname?:unknown }
const profileObservers = new Map<string, Set<() => void>>();
function profileKey(dir:string,cid:string):string { return resolve(path(dir,cid)); }
/** Passive post-commit observation; never acquires presence or marks data read. */
export function subscribeHumanProfile(dir:string,cid:string,onCommitted:()=>void,signal:AbortSignal):()=>void {
  if(signal.aborted)return ()=>{};
  const key=profileKey(dir,cid),observers=profileObservers.get(key)??new Set<()=>void>();
  profileObservers.set(key,observers);observers.add(onCommitted);
  const dispose=()=>{observers.delete(onCommitted);if(!observers.size)profileObservers.delete(key);signal.removeEventListener('abort',dispose);};
  signal.addEventListener('abort',dispose,{once:true});return dispose;
}
function publishHumanProfile(dir:string,cid:string):void {
  for(const observer of [...(profileObservers.get(profileKey(dir,cid))??[])]) {
    try { observer(); } catch { /* A committed write cannot fail through an observer. */ }
  }
}
export function workspaceProfile(value:HumanProfileInput):HumanProfile {
  const optional=(field:unknown)=>field==null || field==='' ? null : profileName(field);
  return {fullName:optional(value.fullName),name:optional(value.name),surname:optional(value.surname)};
}
export function profileName(value:unknown):string {if(typeof value!=='string' || !value.trim() || value.length>100 || /[\x00-\x1f\x7f]/.test(value))throw Error('Name and Surname require printable text');return value.trim();}
// Profiles are keyed by the bound identity's address `<agentId>@<principalCid>` (several identities share one CID).
const validKey=(key:string)=>parseAddress(key)!==null;
function path(dir:string,key:string){if(!validKey(key))throw Error('Invalid identity');return join(dir,'human-'+createHash('sha256').update(key).digest('hex')+'.json');}
// Profile files and their directory must be regular, unlinked and owned by this user. Permission bits
// are not validated; new files are still created 0600 in a 0700 directory.
export function readHumanProfile(dir:string,cid:string):HumanProfile|undefined {if(!validKey(cid))return;const file=path(dir,cid);if(!existsSync(file))return;const stat=lstatSync(file);if(!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.uid!==process.getuid?.())throw Error('Regular owned profile path required');const row=JSON.parse(readFileSync(file,'utf8'));return workspaceProfile(row);}
export function writeHumanProfile(dir:string,cid:string,value:HumanProfileInput):HumanProfile {
  const row=workspaceProfile(value);mkdirSync(dir,{recursive:true,mode:0o700});
  const directory=lstatSync(dir);if(!directory.isDirectory() || directory.isSymbolicLink() || directory.uid!==process.getuid?.())throw Error('Owned profile directory required');
  const file=path(dir,cid);if(existsSync(file)){const stat=lstatSync(file);if(!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.uid!==process.getuid?.())throw Error('Regular owned profile path required');}
  const temporary=file+'.'+randomUUID();writeFileSync(temporary,JSON.stringify(row)+'\n',{mode:0o600,flag:'wx'});renameSync(temporary,file);publishHumanProfile(dir,cid);return row;
}
