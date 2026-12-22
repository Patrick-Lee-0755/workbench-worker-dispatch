import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { digest, atomic, regular } from "./memory-mirror.js";

export const dayOf = (now:number) => new Date(now + 8*3600000).toISOString().slice(0,10);
const name = "bot-memory.sqlite";
const stones = "tombstones.json";
const dateFormat = /^\d{4}-\d{2}-\d{2}$/;
export function directory(p:string) {
  mkdirSync(p,{recursive:true,mode:0o700});
  const st=lstatSync(p);
  if(!st.isDirectory() || st.uid!==process.getuid?.()) throw Error("unsafe directory");
}
export function integrity(db:DatabaseSync) {
  if(db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw Error("sqlite integrity");
}
async function copyOnline(db:DatabaseSync,source:string,out:string) {
  if(typeof backup==="function") await backup(db,out);
  else execFileSync("/usr/bin/python3",["-c",
    'import sqlite3,sys; a=sqlite3.connect(sys.argv[1]); b=sqlite3.connect(sys.argv[2]); a.backup(b); b.close(); a.close()',source,out]);
}
function hashes(dir:string) {
  return [name,stones].map(key=>{
    const p=join(dir,key);
    if(!lstatSync(p).isFile()) throw Error("not regular");
    return digest(readFileSync(p));
  });
}
export function verify(dir:string) {
  const m=JSON.parse(regular(join(dir,"manifest.json")));
  if(m.format!=="task-deck-memory-v1" || JSON.stringify(m.sha256)!==JSON.stringify(hashes(dir))) throw Error("snapshot mismatch");
  const db=new DatabaseSync(join(dir,name),{readOnly:true});
  try { integrity(db); } finally { db.close(); }
  return m;
}
export async function snapshot(root:string, db:DatabaseSync, now:number, fingerprint:string) {
  const base=join(root,"Backups"),day=dayOf(now);
  directory(base);
  const dest=join(base,day),tmp=mkdtempSync(join(base,".staging-"));
  try {
    integrity(db);
    await copyOnline(db,join(root,name),join(tmp,name));
    const cold=new DatabaseSync(join(tmp,name));
    try {
      cold.exec("PRAGMA journal_mode=DELETE");
      const tombstones=cold.prepare("SELECT memory_id memoryId,bot_id botId,max_revoked_version maxRevokedVersion,content_digest contentDigest,revoked_at revokedAt,reason,action FROM memory_tombstones").all();
      atomic(join(tmp,stones),JSON.stringify({version:1,savedAt:now,tombstones}));
    } finally { cold.close(); }
    atomic(join(tmp,"manifest.json"),JSON.stringify({format:"task-deck-memory-v1",day,now,fingerprint,files:[name,stones],sha256:hashes(tmp)}));
    verify(tmp);
    const prior=join(base,".previous-"+day);
    if(existsSync(prior)) {
      if(!existsSync(dest)) renameSync(prior,dest);
      else {verify(dest);verify(prior);rmSync(prior,{recursive:true});}
    }
    if(existsSync(dest)){verify(dest);renameSync(dest,prior);}
    try {renameSync(tmp,dest);}catch(e){if(existsSync(prior))renameSync(prior,dest);throw e;}
    verify(dest);
    if(existsSync(prior))rmSync(prior,{recursive:true});
    for(const folder of readdirSync(base,{withFileTypes:true})){
      if(!folder.isDirectory() || !dateFormat.test(folder.name) || folder.name>=dayOf(now-29*86400000))continue;
      const old=join(base,folder.name);
      if(readdirSync(old).sort().join(",")!==[name,stones,"manifest.json"].sort().join(","))continue;
      try { if(verify(old).day===folder.name)rmSync(old,{recursive:true}); } catch { /* preserve unrecognized data */ }
    }
  } finally {rmSync(tmp,{recursive:true,force:true});}
}
export async function restore(root:string,day:string,target:string,dry:boolean) {
  if(!dateFormat.test(day)||existsSync(target)) throw Error("requires new destination");
  const dir=join(root,"Backups",day);
  if(verify(dir).day!==day)throw Error("wrong day");
  const tombs=new Map();
  for(const p of [join(dir,stones),join(root,stones)]){
    const list=JSON.parse(regular(p)||'{"tombstones":[]}').tombstones;
    for(const t of list) if(!tombs.has(t.memoryId)||t.maxRevokedVersion>=tombs.get(t.memoryId).maxRevokedVersion)tombs.set(t.memoryId,t);
  }
  if(dry)return;
  mkdirSync(target,{mode:0o700});
  const source=join(dir,name),db=new DatabaseSync(source,{readOnly:true});
  try {
    atomic(join(target,stones),JSON.stringify({version:1,savedAt:Date.now(),tombstones:[...tombs.values()]}));
    await copyOnline(db,source,join(target,name));
    const {BotMemoryService}=await import("./bot-memory.js");
    const service=new BotMemoryService({stateDirectory:target,enabled:true});
    try {integrity(await service.maintenanceDb());} finally {service.close();}
  } finally {db.close();}
}
