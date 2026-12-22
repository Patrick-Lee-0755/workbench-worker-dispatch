import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
export function atomic(file: string, text: string) {
  const tmp = file + "." + randomUUID();
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}

export function regular(file: string) {
  const st = lstatSync(file, {throwIfNoEntry:false});
  if (!st) return "";
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.()) throw Error("unsafe file");
  return readFileSync(file,"utf8");
}

const start = "<!-- task-deck:verified ";
const end = "<!-- /task-deck:verified -->";
function block(text: string) {
  const i = text.indexOf(start);
  if (i < 0) return null;
  const j = text.indexOf(" -->\n",i), k = text.indexOf(end,j);
  if (j < 0 || k < 0 || text.indexOf(start,i+1) >= 0 ||
    digest(text.slice(j+5,k)) !== text.slice(i+start.length,j)) throw Error("edited mirror");
  return {i,k:k+end.length};
}
export function syncMirror(dir: string, rows: {title:string;content:string;memoryType:string}[], redact:(s:string)=>string) {
  const file = join(dir,"MEMORY.md"), old = regular(file), b = block(old);
  const clean = (s:string) => redact(s).replace(/https?:\/\/\S+|<!--/gu,"[…]").replace(/\s+/gu," ");
  const body = ["## 生效记忆（自动镜像，请在工作台纠正）", ...rows.map(r =>
    "- [" + (r.memoryType === "preference" ? "偏好" : "项目") + "] " + clean(r.title) + " · " + clean(r.content)), ""].join("\n");
  const piece = start + digest(body) + " -->\n" + body + end;
  const next = b ? old.slice(0,b.i)+piece+old.slice(b.k) : old+"\n\n"+piece+"\n";
  if(next !== old) {
    if(regular(file)!==old) throw Error("mirror concurrently edited");
    atomic(file,next);
  }
}

export interface DailyStatus { last?: number; mirror: boolean; backup?: string; error?:boolean }
export function dailyStatus(dir:string, root:string, id:string):DailyStatus {
  try {
    const state = JSON.parse(regular(join(dir,"daily.json")) || "{}");
    return {last:state.bots?.[id]?.at, mirror:!!block(regular(join(root,id,"MEMORY.md"))),
      backup:state.day && regular(join(dir,"Backups",state.day,"manifest.json")) ? state.day : undefined,
      error:!!regular(join(dir,"daily-error"))};
  } catch { return {mirror:false,error:true}; }
}
