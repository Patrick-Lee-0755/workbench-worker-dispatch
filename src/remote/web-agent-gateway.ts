import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, realpath, open, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

export type WebAgentTarget = "gemini" | "dot";
export interface WebAgentDispatchInput {
  target: WebAgentTarget; prompt: string; url?: string; spaceId?: number; spaceName?: string;
  mode?: "task" | "chat"; model?: string; workspace?: string; attachments?: string[];
}
export interface WebAgentResult {
  ok: boolean; spaceId?: number; url?: string; state?: string; sent?: boolean;
  error?: string; notice?: string; [key: string]: unknown;
}
export interface WebAgentBrowserDriver {
  dispatchGemini(params: WebAgentDispatchInput): Promise<WebAgentResult>;
  dispatchDot(params: WebAgentDispatchInput): Promise<WebAgentResult>;
  inspectSpace(spaceId: number): Promise<WebAgentResult>;
  closeSpace(spaceId: number, options?: {force?: boolean; expectedUrl?: string}): Promise<WebAgentResult>;
  listSpaces(): Promise<WebAgentResult>;
}
const GEMINI_DEFAULT_URL = "https://gemini.google.com/app";
function defaultWebAgentUrl(target: WebAgentTarget): string | undefined {
  if (target === "gemini") return GEMINI_DEFAULT_URL;
  const envUrl = process.env.WORKBENCH_WEB_AGENT_DOT_URL?.trim();
  return envUrl || undefined;
}
// Match the raw representation, not a URL parser's normalized hostname/path.
const routes = {
  gemini: "^https://gemini\\.google\\.com/app(?:/[A-Za-z0-9_-]+)?$",
  dot: "^https://chatgpt\\.com/dots/[A-Za-z0-9_~-]+(?:/[A-Za-z0-9_~-]+)*$",
};
const controls = /[\u0000-\u001f\u007f-\u009f]/u;
export function validateWebAgentUrl(value: unknown, target?: WebAgentTarget): string {
  if (typeof value !== "string" || value.length > 300 || controls.test(value)
    || !(target ? [routes[target]] : Object.values(routes)).some(r => r && new RegExp(r).test(value)))
    throw new Error("不允许的 web-agent URL");
  return value;
}
export function validateSpaceId(value: unknown): number {
  if (!(typeof value === "number" || (typeof value === "string" && /^[1-9]\d{0,6}$/.test(value)))) throw new Error("无效空间号");
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1 || id > 1_000_000) throw new Error("无效空间号");
  return id;
}
function shortName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 80 || controls.test(value) || value !== value.trim())
    throw new Error("名称必须为不超过 80 字的非空单行");
  return value;
}
function loadWorkspaceAliases(): Record<string, string> {
  const raw = process.env.WORKBENCH_WEB_AGENT_WORKSPACES_JSON?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim() && v.length <= 80 && !controls.test(v)) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}
export function resolveWebAgentWorkspace(value: string = "none"): string | null {
  const name = shortName(value);
  if (name === "none") return null;
  const aliases = loadWorkspaceAliases();
  return Object.hasOwn(aliases, name) ? aliases[name]! : name;
}
const maxBytes = 25 * 1024 * 1024;
function physicalSpelling(p: string): string {
  return process.platform === "darwin" && /^\/(tmp|var)(\/|$)/.test(p) ? "/private" + p : p;
}
async function checkAttachment(input: string) {
  const file = typeof input === "string" ? physicalSpelling(input) : input;
  if (typeof file !== "string" || !path.isAbsolute(file) || path.normalize(file) !== file || controls.test(file))
    throw new Error("附件必须是规范绝对路径");
  for (let parent = path.dirname(file);;) {
    const st = await lstat(parent);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("附件目录不可包含符号链接");
    if (parent === path.dirname(parent)) break;
    parent = path.dirname(parent);
  }
  const st = await lstat(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes || await realpath(file) !== file)
    throw new Error("附件必须为无符号链接且不超过 25 MiB 的普通文件");
  return st;
}
export async function validateWebAgentDispatch(p: WebAgentDispatchInput) {
  if (!p || (p.target !== "gemini" && p.target !== "dot")) throw new Error("未知目标");
  if (typeof p.prompt !== "string" || !p.prompt.trim() || p.prompt.includes("\0") || Buffer.byteLength(p.prompt) > 512*1024)
    throw new Error("提示词为空或过长");
  const mode = p.mode ?? "task";
  if (mode !== "task" && mode !== "chat") throw new Error("未知模式");
  if (p.model !== undefined && (p.target !== "gemini" || !["carbon","neon"].includes(p.model))) throw new Error("仅支持 Gemini Carbon/Neon");
  const attachments = p.attachments ?? [];
  if (!Array.isArray(attachments) || attachments.length > 8) throw new Error("最多 8 个附件");
  for (const file of attachments) await checkAttachment(file);
  if (new Set(attachments.map(f => path.basename(f))).size !== attachments.length) throw new Error("附件重名");
  const fallbackUrl = defaultWebAgentUrl(p.target);
  const resolvedInputUrl = p.url === undefined ? fallbackUrl : p.url;
  if (resolvedInputUrl === undefined) {
    throw new Error("Dot 派发需要显式指定 --url 或设置 WORKBENCH_WEB_AGENT_DOT_URL");
  }
  return { ...p, mode, url: validateWebAgentUrl(resolvedInputUrl, p.target),
    explicitUrl: p.url !== undefined, ...(p.spaceId !== undefined ? {spaceId:validateSpaceId(p.spaceId)} : {}),
    spaceName: shortName(p.spaceName ?? ("Workbench " + p.target)), connector: p.target === "gemini" ? resolveWebAgentWorkspace(p.workspace) : null, attachments };
}

// EGO receives private regular files, not mutable source pathnames checked earlier.
async function stagedFiles<T>(files: string[], run: (names: string[]) => Promise<T>) {
  if (!files.length) return run([]);
  const dir = await mkdtemp(path.join(await realpath(tmpdir()),"workbench-web-agent-"));
  try {
    const names: string[] = [];
    for (const [i,input] of files.entries()) {
      const file = physicalSpelling(input);
      const before = await checkAttachment(file);
      // Darwin O_NOFOLLOW_ANY applies to every component atomically at open().
      const noLinks = process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;
      const fd = await open(file, constants.O_RDONLY | noLinks | constants.O_NONBLOCK);
      try {
        const st = await fd.stat();
        if (await realpath(file) !== file || !st.isFile() || st.ino !== before.ino || st.dev !== before.dev || st.size > maxBytes) throw new Error("附件已变化");
        const buf = Buffer.alloc(st.size);
        let pos = 0;
        while (pos < buf.length) { const {bytesRead} = await fd.read(buf,pos,buf.length-pos,pos); if (!bytesRead) throw new Error("附件已变化"); pos += bytesRead; }
        const after = await fd.stat();
        if (after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) throw new Error("附件已变化");
        const sub = path.join(dir,String(i)); await mkdir(sub,{mode:0o700});
        const name = path.join(sub,path.basename(file)); await writeFile(name,buf,{flag:"wx",mode:0o600}); names.push(name);
      } finally { await fd.close(); }
    }
    return await run(names);
  } finally { await rm(dir,{recursive:true,force:true}); }
}

// Executed in the top document only. The only text we read comes from UI controls,
// the composer, and the latest outgoing message for an exact delivery receipt.
const DOM_PROGRAM = String.raw`
function probe(arg) {
  const { op, key, value, expected, allowedInitialTransition, target, config } = arg;
  const url = location.href;
  const visible = el => !!el && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const all = (q,scope=document) => Array.from(scope.querySelectorAll(q)).filter(visible);
  const uniq = xs => xs.length === 1 ? xs[0] : null;
  const label = el => (el?.getAttribute("aria-label") || el?.innerText || el?.getAttribute("title") || "").trim();
  const text = el => (el?.innerText || el?.textContent || "").trim();
  const safe = url.length <= 300 && (new RegExp(arg.routes[target])).test(url)
    && (!expected || url === expected || (allowedInitialTransition && expected === "https://gemini.google.com/app" && /^https:\/\/gemini\.google\.com\/app\/[A-Za-z0-9_-]+$/.test(url)));
  const authUrl = /^https:\/\/(accounts\.google\.com|auth\.openai\.com)\//.test(url) || /^https:\/\/chatgpt\.com\/auth\//.test(url);
  if (!safe) return { state:authUrl ? "auth_required" : "untrusted_url" };
  const dialogs = all('[role=dialog],dialog[open],[aria-modal=true]');
  const history = '.message-content,.message-body,.message-bubble,.message-text';
  const outsideHistory = e => !e.closest(history);
  const markedOutgoing = all(target==="dot" ? '[data-message-author-role=user],[data-testid=user-message]' : 'user-query,[data-message-author-role=user],[data-testid=user-message]');
  const dotBubbles = target==="dot" && !document.querySelector('[data-message-author-role],[data-testid=user-message]');
  const outgoingKind = dotBubbles ? "dot-bubbles" : "marked-user";
  const outgoing = dotBubbles
    ? all('.message-content .message-bubble').map(bubble=>uniq(all(".message-text",bubble)) || bubble)
    : markedOutgoing;
  const uiOnly = e => outsideHistory(e) && !e.closest('user-query,model-response,[data-message-author-role],article,[contenteditable=true],textarea');
  const controls = all('button,[role=button],[role=tab],[role=menuitem],[role=option],[role=radio],[role=menuitemradio]').filter(uiOnly);
  const auth = /(?:验证码|两步验证|登录后继续|验证您的身份|已达.{0,8}(限额|上限)|账号受到限制|captcha|verify your identity|verification code|rate limit|usage limit|unusual traffic|sign in to continue)/i;
  const alerts = all('[role=alert],[role=status],h1,h2,[data-testid*=challenge],[data-test-id*=quota],[data-testid*=rate-limit],form[action*=login]').filter(uiOnly);
  if (all('input[type=password],input[autocomplete=one-time-code],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[title*="challenge" i]').length
      || [...alerts,...dialogs].some(e=>auth.test(text(e).slice(0,1200)))
      || controls.some(e=>/^(登录|登入|Sign in|Log in)$/i.test(label(e)))) return {state:"auth_required"};
  const approval = /^(允许|始终允许|确认授权|批准|批准一次|确认执行|确认|授权|Allow|Allow once|Always allow|Approve|Approve once|Authorize|Confirm|Confirm action)(?:[.!。！])?$/i;
  // Tool cards can sit inside an assistant turn, so scan their actionable controls too.
  if (all('button,[role=button]').some(e=>approval.test(label(e))) || dialogs.some(e=>/确认|批准|授权|权限|approve|permission|confirm|authorize/i.test(text(e).slice(0,1200))))
    return {state:"needs_approval",hint:"发现待人工核对的确认卡"};
  const eq = (el,s) => label(el)===s || text(el)===s;
  const benign = dialogs.length===1 && /^(欢迎使用|Welcome to) (Gemini|ChatGPT)/i.test(text(dialogs[0]))
    && uniq(all('button,[role=button]',dialogs[0]).filter(e=>["知道了","跳过","Got it","Dismiss"].some(s=>eq(e,s))));
  if (dialogs.length && !benign) return {state:"needs_approval",hint:"存在未识别的弹窗，请人工核对"};
  if (benign && op==="dismiss") {benign.click(); return {state:"dismissed"};}
  if (dialogs.length) return {state:"welcome"};
  if (op!=="receipt" && (controls.some(e=>/^(Stop generating|Stop response|Stop|停止生成|停止回答|停止响应)$/i.test(label(e))) || all('[data-testid=stop-button],[aria-busy=true][role=log]').length))
    return {state:"running"};
  if (op==="state") return {state:"idle_or_done"};
  const editors = all('#prompt-textarea,rich-textarea .ql-editor[contenteditable=true],[role=textbox][contenteditable=true],textarea[placeholder],div.ProseMirror[contenteditable=true]').filter(e=>outsideHistory(e) && !e.disabled && !e.classList.contains("ql-clipboard"));
  const editor = uniq(editors);
  const sendButton = e => e.matches('[data-testid=send-button],[data-test-id=send-button]') || /^(Send|Send message|Send prompt|发送|发送消息|发送提示)$/i.test(label(e));
  const safeComposer = e => e && e!==document.body && e!==document.documentElement && outsideHistory(e) && !e.querySelector('.message-content');
  const namedForm = editor?.closest('form,input-area-v2,input-container,[data-testid=composer]');
  let form = safeComposer(namedForm) ? namedForm : null;
  if(!form){
    for(let el=editor?.parentElement,n=0;n<8 && safeComposer(el);el=el.parentElement,n++){
      form=el;
      if(controls.some(control=>el.contains(control) && sendButton(control)))break;
    }
  }
  const chipSelector = '[data-at-mention-chip="true"],.inline-chip-pill,[data-doc-chip-title],[data-chip-raw-text],[data-connector-name],[data-testid*=connector-chip],.mention-chip,[data-type=mention],entity-mention,[contenteditable=false][data-mention]';
  const cleanInvisible = s => s.replace(/[\uFEFF\u200B]/g,"");
  const nameOf = e => cleanInvisible(e.getAttribute("data-doc-chip-title") || e.getAttribute("data-connector-name")
    || text(e.querySelector(".inline-chip-label")) || e.getAttribute("data-chip-raw-text") || text(e)).trim().replace(/^@/,"");
  const nodes = form ? all(chipSelector,form) : [];
  // Deduplicate the nested wrapper and pill, not two distinct chips with the same name.
  const chipNodes = nodes.filter(el=>!nodes.some(other=>other!==el && el.contains(other)));
  const chips = chipNodes.map(nameOf);
  const draft = () => {
    if (!editor) return null;
    if (typeof editor.value==="string") return editor.value;
    // innerText preserves the editor's paragraph/newline structure. Only strip the
    // verified chip prefix, not occurrences of its name in the actual user prompt.
    let str=chips.length ? cleanInvisible(editor.innerText) : editor.innerText;
    for (const name of chips) for (const prefix of ["@"+name,name]) {
      if(str.startsWith(prefix)) {str=str.slice(prefix.length).replace(/^[ \u00a0]/,"");break;}
    }
    return (chips.length ? cleanInvisible(str) : str).replace(/\r\n/g,"\n");
  };
  const modelOf = el => {const m=(label(el)+" "+text(el)).match(/\b(carbon|neon|hydrogen)\b/ig)||[];return new Set(m.map(x=>x.toLowerCase())).size===1 ? m[0].toLowerCase():null;};
  const outsideSidebar = e => !e.closest('nav,side-navigation-content,conversations-list,.conversations-container,mat-sidenav,bard-sidenav');
  const modelCandidates = controls.filter(e=>outsideSidebar(e) && e.matches('[data-test-id=bard-mode-menu-button],[data-test-id*=mode-menu],[aria-label*="模式选择器"],[aria-label*="mode switcher" i],[aria-haspopup=true],[data-test-id*=mode-switcher],[data-testid*=model-switch],[aria-haspopup=menu],[aria-haspopup=listbox],.input-area-switch') && !!modelOf(e));
  const explicitModelButtons = modelCandidates.filter(e=>e.matches('[data-test-id=bard-mode-menu-button],bard-mode-switcher button,[aria-label*="模式选择器"],[aria-label*="mode switcher" i]'));
  const modelButton = uniq(explicitModelButtons.length ? explicitModelButtons : modelCandidates);
  const options = controls.filter(e=>e.matches('[role=option],[role=menuitem],[role=menuitemradio],[role=radio]') || e.closest('[role=listbox],[role=menu],mat-menu-content'));
  const modeNames = {task:["Task","任务","工作模式"],chat:["Chat","对话","聊天"]};
  const modeCandidates = m => {
    const names=modeNames[m];
    const byText=controls.filter(e=>names.includes(text(e)));
    const segmented=byText.filter(e=>e.matches("button.gem-segmented-button-action"));
    if(segmented.length)return segmented;
    const hasSegments=controls.some(e=>e.matches("button.gem-segmented-button-action"));
    if(hasSegments)return [];
    const selectable = e => e.hasAttribute("aria-pressed") || e.hasAttribute("aria-selected") || e.matches('[role=tab],[role=radio]');
    const legacy=byText.filter(selectable);
    return legacy.length ? legacy : controls.filter(e=>selectable(e) && names.includes(label(e)));
  };
  const modeButton = m => uniq(modeCandidates(m));
  const modeVisible=Object.keys(modeNames).some(m=>modeCandidates(m).length>0) || controls.some(e=>e.matches("button.gem-segmented-button-action"));
  const active = e=>e && (e.getAttribute("aria-selected")==="true" || e.getAttribute("aria-pressed")==="true" || e.getAttribute("data-state")==="active" || e.classList.contains("selected") || e.classList.contains("active"));
  const activeModes = ["task","chat"].filter(m=>active(modeButton(m)));
  const mode = uniq(activeModes);
  const modeVerified = mode===config?.mode || (!modeVisible && config?.allowLockedMode===true);
  const uploaded = config?.fileNames || [];
  const inputs = Array.from(document.querySelectorAll("input[type=file]")).filter(e=>!e.disabled && outsideHistory(e));
  const tagged = uniq(inputs.filter(e=>e.getAttribute("data-workbench-file-input")===arg.fileMarker));
  const markedFiles = tagged?.files ? Array.from(tagged.files,f=>f.name) : [];
  const exactFiles = names => names.length===uploaded.length && new Set(names).size===uploaded.length && uploaded.every(n=>names.includes(n));
  const inPreview = e => outsideHistory(e) && !editor?.contains(e) && !e.closest('[contenteditable=true],textarea');
  const leaves = nodes => nodes.filter(el=>!nodes.some(child=>child!==el && el.contains(child)));
  const explicit = form ? leaves(all('[data-testid*=file-pill],[data-testid*=attachment-chip],[data-file-name],.file-preview,.attachment-chip',form).filter(inPreview)) : [];
  const fileLike = s => !!s && s.length<=255 && /^[^/\\\n\r]+\.[\p{L}\p{N}]{1,15}$/u.test(s);
  const signals = el => [el.getAttribute("data-file-name"),el.getAttribute("title"),el.getAttribute("alt"),el.getAttribute("aria-label"),text(el)];
  const fallback = form && !explicit.length && uploaded.length ? all('img[alt],[title],[aria-label],button,span,p,div',form).filter(inPreview)
    .map(el=>({el,name:signals(el).find(s=>uploaded.includes(s)) || signals(el).find(fileLike)})).filter(x=>x.name) : [];
  // One attachment card can expose both a wrapper label and a nested display name.
  // Drop redundant ancestor observations, never duplicates from separate cards.
  const seen = fallback.filter(({el,name})=>!fallback.some(o=>o.name===name && o.el!==el && el.contains(o.el)));
  const previews = explicit.length ? explicit.map(el=>signals(el).find(s=>uploaded.includes(s)) || signals(el).find(Boolean) || "")
    : seen.map(x=>x.name);
  const fileCount = Math.max(previews.length,markedFiles.length);
  // A single exact list is sufficient, but a second visibly contradictory list is not.
  const fileMatch = previews.length || markedFiles.length
    ? (!previews.length || exactFiles(previews)) && (!markedFiles.length || exactFiles(markedFiles)) : uploaded.length===0;
  // Compare content inside the document. Never print page or composer text.
  const normalizeDraft = s => s.replace(/\r\n/g,"\n");
  const quillComparable = s => normalizeDraft(s).replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g,"");
  // Gemini's rich-query Quill editor turns lines into <p>/<li> blocks and renders Markdown list markers/backticks.
  // Compare non-empty lines in exact order so collapsed newlines ("a\n\nb" -> "a b") still fail closed.
  const quillLines = s => normalizeDraft(s).split("\n")
    .map(line => line.replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/,"").replace(/[\uFEFF\u200B\x60]/g,"").replace(/[ \t]+/g," ").trim())
    .filter(Boolean);
  const quillLinesMatch = (a,b) => {const la=quillLines(a), lb=quillLines(b); return lb.length>0 && la.length===lb.length && la.every((x,i)=>x===lb[i]);};
  const quillSemantic = s => quillLines(s).join("\n");
  const composer = draft();
  const empty = !!editor && cleanInvisible(composer||"").trim()==="";
  const rich = target==="gemini" ? editor?.matches("rich-textarea .ql-editor") : editor?.matches('div.ProseMirror[contenteditable="true"]');
  const promptMatches = typeof config?.prompt==="string" && composer!==null
    && (normalizeDraft(composer)===normalizeDraft(config.prompt)
      || (!!rich && (quillComparable(composer)===quillComparable(config.prompt) || quillLinesMatch(composer,config.prompt))));
  // Role-free Dot history can add a reply bubble immediately after the outgoing
  // bubble. Correlate the first new bubble, never an unrelated later echo.
  const lastUser = dotBubbles && Number.isSafeInteger(config?.sentCount) ? outgoing[config.sentCount] : outgoing.at(-1);
  const msgParts = op==="receipt" && lastUser ? all('.query-text,[data-testid=user-message-text],.whitespace-pre-wrap',lastUser) : [];
  // Gemini may add an expand/collapse label or render only a prefix for a long
  // query. A new turn still has to match the submitted prompt, not just be nonempty.
  const squash = s => s.replace(/\s+/g," ").trim();
  const wanted = op==="receipt" ? squash(config.prompt):"";
  const wantedSemantic = op==="receipt" ? quillSemantic(config.prompt):"";
  const stripGemini = str => {
    let line=str.trimStart().replace(/^(?:你说|You said)\s+/i,"");
    if(config?.connector){
      const name=config.connector;
      const bare=line.startsWith("@")?line.slice(1):line;
      if(bare.startsWith(name) && /^\s/u.test(bare.slice(name.length)))line=bare.slice(name.length).trimStart();
      const tail=line.trimEnd();
      const sep=tail.lastIndexOf("\n");
      if(sep>=0){
        const endLine=tail.slice(sep+1).trim();
        if(endLine===name || endLine==="@"+name) line=tail.slice(0,sep).trimEnd();
      }
    }
    return line;
  };
  const matchesSingle = s => {
    const flatAllowed = target!=="dot" || !wantedSemantic.includes("\n");
    const eq=(actual,sem)=>!!actual && ((flatAllowed && actual===wanted) || (!!wantedSemantic && sem===wantedSemantic));
    if(eq(squash(s),quillSemantic(s)))return true;
    const foldSuffix=/(?:\s*(?:…|\.\.\.))?\s*(?:展开(?:全文)?|收起|Show (?:more|less)|Read more|Expand|Collapse)$|\s*(?:…|\.\.\.)$/i;
    const truncated=foldSuffix.test(s);
    const trim=s.replace(foldSuffix,"").trimEnd();
    const actual=squash(trim), sem=quillSemantic(trim);
    return eq(actual,sem)
       || ((target!=="dot" || truncated) && ((flatAllowed && wanted.length>=96 && actual.length>=40 && wanted.startsWith(actual))
       || (wantedSemantic.length>=96 && sem.length>=40 && wantedSemantic.startsWith(sem))));
  };
  const matchesMessage = raw => {
    // Try exact author text first: a prompt can intentionally start with “You said”.
    if(matchesSingle(raw))return true;
    if(target!=="gemini")return false;
    if(matchesSingle(stripGemini(raw)))return true;
    // Some layouts concatenate folded and expanded representations. Only split
    // repeated accessibility headers; each visible segment must still correlate.
    if(!/^(?:你说|You said)\s/i.test(raw))return false;
    const repeated=raw.split(/\s+(?=(?:你说|You said)\s)/i);
    return repeated.length>1 && repeated.every(s=>matchesSingle(stripGemini(s)));
  };
  const delivered = !!lastUser && op==="receipt" && (!dotBubbles || empty) && [...msgParts,lastUser].some(e=>matchesMessage(text(e)));
  const safeReadings = {state:"idle_or_done",editor:!!editor,mode,modeVerified,model:modelOf(modelButton),chips,fileMatch,fileCount,
    delivered,count:outgoing.length,outgoingKind,empty,promptMatches,url};
  if (op==="read" || op==="receipt") return safeReadings;
  if (key==="prepareFiles") {
    let input=uniq(inputs);
    if(!input && target==="gemini"){
      const media=/\.(?:png|jpe?g|webp|gif|bmp|heic|heif|mp4|mov|webm)$/i;
      const mediaInput=e=>/(?:^|,)\s*image\/\*/i.test(e.getAttribute("accept")||"");
      if(uploaded.length && uploaded.every(n=>media.test(n)))input=uniq(inputs.filter(mediaInput));
      else{
        const docs=inputs.filter(e=>!mediaInput(e));
        const preferred=docs.filter(e=>e.closest("images-files-uploader"));
        input=uniq(preferred.length?preferred:docs);
      }
    }
    if (!editor || !form || !empty || fileCount || !input || input.files?.length || tagged || (uploaded.length>1 && !input.multiple)) return {state:"upload_unverified"};
    // Stamp the validated top-document input: the SDK must not fall back to a child frame.
    input.setAttribute("data-workbench-file-input",arg.fileMarker);
    return {state:"prepared"};
  }
  const typedConnector = config?.connector;
  const exactConnector = !typedConnector ? !chips.length : chips.length===1 && chips[0]===typedConnector;
  let control;
  if (key==="mode") control=modeButton(value);
  if (key==="modelMenu") control=modelButton;
  if (key==="model") control=uniq(options.filter(e=>modelOf(e)===value));
  if (key==="connector") {
    const actual=options.filter(e=>e.matches('button[role="menuitem"].at-mentions-v2-item'));
    const pool=actual.length ? actual : options;
    control=uniq(pool.filter(e=>eq(e,value) || all("[data-connector-name],.name,.title",e).some(child=>eq(child,value))));
  }
  if (key==="focus") {
    if (!editor || !empty || (chips.length && !exactConnector) || (fileCount && !fileMatch)) return {state:"draft_conflict"};
    if (!editor.contains(document.activeElement)) editor.focus();
    if (!editor.contains(document.activeElement)) return {state:"missing"};
    if(chips.length){
      // Ensure native paste lands after the chip even if the option or a file
      // upload took focus; collapse a DOM selection rather than rewriting Quill.
      const selection=window.getSelection();
      if(!selection)return {state:"missing"};
      const range=document.createRange();
      const tail=editor.lastElementChild;
      range.selectNodeContents(tail?.matches("p,div") && tail.getAttribute("contenteditable")!=="false" ? tail : editor);
      range.collapse(false);
      selection.removeAllRanges(); selection.addRange(range);
    }
    return {state:"acted"};
  }
  if (key==="send") {
    if (!promptMatches || !fileMatch || !exactConnector || !editor || (target==="gemini" && (!modeVerified || modelOf(modelButton)!==config.modelReadback)))
      return {state:"draft_conflict"};
    control=uniq(controls.filter(sendButton));
  }
  if (!control || control.disabled || control.getAttribute("aria-disabled")==="true") return {state:"missing"};
  control.click(); return {state:"acted",count:outgoing.length,outgoingKind};
}`;


const DRIVER_PROGRAM = String.raw`
const c = CONFIG;
const result = async () => {
 const spaces = await listTaskSpaces();
 const safeName = s => typeof s==="string" ? s.replace(/[\x00-\x1f\x7f]/g," ").slice(0,80):"";
 if(c.action==="spaces") return {ok:true, spaces:spaces.map(s=>({id:s.id,name:safeName(s.name),ownership:s.ownership,active:!!s.active}))};
 const prior=spaces.find(s=>s.id===c.spaceId);
 const sid=c.spaceId;
 if(sid && !prior && c.action==="inspect") return {ok:true,spaceId:sid,exists:false,state:"closed"};
 if(sid && !prior && c.action==="close") return {ok:true,spaceId:sid,alreadyClosed:true,closed:true};
 if(sid && !prior && !c.explicitUrl) return {ok:false,spaceId:sid,state:"closed",error:"空间已关闭，未指定可续聊 URL"};
 if(prior?.ownership==="agentDelegatedToUser" && !(c.action==="close" && c.force))
   return {ok:c.action==="inspect",exists:true,spaceId:sid,state:"handed_off",ownership:prior.ownership,error:"空间正由用户控制，请先确认后重试"};
 if(prior && !["user","agent","agentDelegatedToUser"].includes(prior.ownership)) return {ok:false,state:"unknown_ownership",spaceId:sid};
 const existingNames=new Set(spaces.map(s=>s.name));
 const freshName=existingNames.has(c.spaceName) ? c.spaceName.slice(0,64)+" "+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,6) : c.spaceName;
 const task = !prior ? await taskSpace(freshName,{profileId:"Default"}) : prior.ownership==="user" ? await claimTaskSpace(sid)
   : prior.ownership==="agentDelegatedToUser" ? await takeOverTaskSpace(sid) : await taskSpace(sid);
 const spaceId=task.spaceId;
 const fail=(state,error)=>({ok:false,state,error,spaceId});
 const claimed=prior?.ownership==="user" || prior?.ownership==="agentDelegatedToUser";
 // If an ID was reused, do not close or adopt unrelated pages. Return control
 // explicitly after a claim even if preflight or an SDK operation fails.
 let returned=false;
 const giveBack=async()=>{if(!returned){await task.handOff();returned=true;}};
 const preserve=async(state,error)=>{if(claimed)await giveBack();return fail(state,error);};
 try {
 const tabs=prior ? await task.tabs():[];
 if(c.action==="close"){
   if(c.expectedUrl && (tabs.length!==1 || tabs[0].url!==c.expectedUrl)) return preserve("url_mismatch","回收目标不匹配，未关闭");
   await task.finish({keep:[]});
   const deadline=Date.now()+2000;
   let closed=false;
   for(;;){
     closed=!(await listTaskSpaces()).some(s=>s.id===sid);
     const remaining=deadline-Date.now();
     if(closed || remaining<=0)break;
     await new Promise(r=>setTimeout(r,Math.min(150,remaining)));
   }
   return {ok:closed,closed,spaceId,...(!closed?{state:"protected_tabs",error:"用户或未知来源标签页受保护"}:{})};
 }
 if(prior && tabs.length!==1) return preserve("ambiguous_tabs","空间中没有唯一的续聊页");
 const valid=(url,t)=>typeof url==="string" && url.length<=300 && (new RegExp(c.routes[t])).test(url);
 const authUrl=url=>/^https:\/\/(accounts\.google\.com|auth\.openai\.com)\//.test(url) || /^https:\/\/chatgpt\.com\/auth\//.test(url);
 const target=c.target || (valid(tabs[0]?.url,"dot") ? "dot":"gemini");
 const inbound=prior ? tabs[0].url:c.url;
 const expected=(prior && !c.explicitUrl) ? inbound:c.url;
 const stop=async(state,error)=>{
   if(claimed || (["auth_required","needs_approval"].includes(state) && c.action==="dispatch")) await giveBack();
   return {...fail(state,error),...(valid(inbound,target)?{url:inbound}:{})};
 };
 if(prior && c.action!=="inspect" && (!valid(inbound,target)||inbound!==expected))
    return stop(authUrl(inbound)?"auth_required":"url_mismatch","原空间页面不符，未派发");
 if(prior && c.action==="inspect" && !valid(inbound,target)){
    if(claimed)await giveBack();
    return authUrl(inbound)?{ok:true,exists:true,spaceId,state:"auth_required"}:fail("untrusted_url","不是受支持的浏览器入口");
 }
 const page=prior ? (tabs[0].label ? task.page(tabs[0].label) : await task.adopt(tabs[0].page)) : task.page("p1");
 if(!prior) await page.goto(c.url);
 const newGemini=target==="gemini" && expected==="https://gemini.google.com/app";
 const config={mode:c.mode,prompt:c.prompt,connector:c.connector,allowLockedMode:target==="gemini" && !newGemini,
    fileNames:(c.attachments||[]).map(f=>f.split("/").at(-1))};
 const fileMarker=c.marker.split("=")[1].slice(0,-1);
 const read=async(op,key,value,transition=false)=>{
    const actual=await page.url();
    if(!valid(actual,target) || (actual!==expected && !(transition && target==="gemini" && expected==="https://gemini.google.com/app")))
       return {state:authUrl(actual)?"auth_required":"untrusted_url"};
    return page.evaluate(probe,{op,key,value,target,expected,routes:c.routes,config,fileMarker,allowedInitialTransition:transition});
 };
 let enteredSend=false;
 try {
  let s=await read("state");
  if(c.action==="inspect"){
    await task.finish({keep:[page.label]});
    if(s.state==="untrusted_url") return fail(s.state,"不是受支持的浏览器入口");
    return {ok:true,exists:true,spaceId,state:s.state==="welcome"?"idle_or_done":s.state,ownership:prior.ownership,...(s.hint?{hint:s.hint}:{})};
  }
  if(s.state==="welcome"){await read("dismiss"); s=await read("state");}
  if(s.state!=="idle_or_done") return stop(s.state,"页面需要人工处理，未发送");
  const wait = async (fn,accepted,attempts=40,interval=250) => {
    const deadline=Date.now()+attempts*interval;
    for(let i=0;i<=attempts;i++){
       const v=await fn();
       if(!["idle_or_done","missing","acted"].includes(v.state) || accepted(v)) return v;
       const remaining=deadline-Date.now();
       if(i===attempts || remaining<=0)break;
       await new Promise(r=>setTimeout(r,Math.min(interval,remaining)));
    }
    return {state:"not_verified"};
  };
  const action=(key,value)=>read("act",key,value);
  let r=await wait(()=>read("read"),x=>x.editor,80,250);
  if(!r.editor || !r.empty || r.fileCount || r.chips.length) return stop(r.state==="idle_or_done"?"draft_conflict":r.state,"输入框不可用或已有草稿，未修改");
  if(target==="gemini"){
    if(!r.modeVerified){
      if(prior || (await action("mode",c.mode)).state!=="acted") return stop("mode_mismatch","无法确认所需模式");
      r=await wait(()=>read("read"),x=>x.modeVerified);
      if(!r.modeVerified) return stop(r.state==="not_verified"?"mode_mismatch":r.state,"模式未核验");
    }
    config.modelReadback=c.model || (["carbon","neon"].includes(r.model)?r.model:"neon");
    if(r.model!==config.modelReadback){
      if((await action("modelMenu")).state!=="acted") return stop("model_mismatch","无法打开模型菜单");
      const selected=await wait(()=>action("model",config.modelReadback),x=>x.state==="acted");
      if(selected.state!=="acted") return stop(selected.state==="not_verified"?"model_mismatch":selected.state,"所需模型不可用");
      r=await wait(()=>read("read"),x=>x.model===config.modelReadback);
      if(r.model!==config.modelReadback) return stop(r.state==="not_verified"?"model_mismatch":r.state,"模型读回与预期不符");
    }
    if(c.connector){
      if((await action("focus")).state!=="acted") return stop("draft_conflict","不能安全聚焦空白输入框");
      await page.keyboard.type("@Workspace");
      const selected=await wait(()=>action("connector",c.connector),x=>x.state==="acted");
      if(selected.state!=="acted") return stop(selected.state==="not_verified"?"connector_missing":selected.state,"未找到唯一的指定连接器");
      r=await wait(()=>read("read"),x=>x.chips?.length===1 && x.chips[0]===c.connector && x.empty);
      if(!r.empty || r.chips?.[0]!==c.connector) return stop(r.state==="not_verified"?"connector_missing":r.state,"连接器标签未核验，未发送");
    }
  }
  if(c.attachments.length){
    const before=await read("read");
    if(before.state!=="idle_or_done" || !before.empty || before.fileCount!==0) return stop(before.state==="idle_or_done"?"draft_conflict":before.state,"附件上传条件不满足");
    const input=await action("prepareFiles");
    if(input.state!=="prepared") return stop(input.state,"没有唯一可信的附件输入框");
    await page.setInputFiles('input[type=file][data-workbench-file-input="'+fileMarker+'"]',c.attachments);
    const uploaded=await wait(()=>read("read"),x=>x.fileMatch);
    if(!uploaded.fileMatch) return stop(uploaded.state==="not_verified"?"upload_unverified":uploaded.state,"附件回读未通过");
  }
  const focus=await action("focus");
  if(focus.state!=="acted") return stop(focus.state,"未聚焦正确输入框");
  await page.keyboard.paste(c.prompt);
  const ready=await read("read");
  if(!ready.promptMatches) return stop(ready.state==="idle_or_done"?"draft_conflict":ready.state,"提示词核验未通过");
  enteredSend=true;
  const sent=await action("send");
  if(sent.state!=="acted") {enteredSend=false;return stop(sent.state,"发送条件未同时满足");}
  config.sentCount=sent.count;
  let emptyAt;
  const correlated = x => {
    if(!valid(x.url,target) || (newGemini ? x.url===expected : x.url!==expected))return false;
    if(x.delivered && x.outgoingKind===sent.outgoingKind && x.count>sent.count)return true;
    // First turn only: independent URL evidence and two observations of a
    // settled, cleared composer. A visible unrelated outgoing turn is not proof.
    if(!newGemini || !x.editor || !x.empty || x.chips.length || x.fileCount || sent.count!==0 || x.count!==0){
      emptyAt=undefined; return false;
    }
    if(emptyAt===x.url)return true;
    emptyAt=x.url; return false;
  };
  const receipt=await wait(()=>read("receipt",null,null,true),correlated,48,250);
  const url=await page.url();
  if(receipt.state!=="idle_or_done" || !valid(url,target) || url!==receipt.url){
     if(["auth_required","needs_approval"].includes(receipt.state))return stop(receipt.state,"已尝试发送，但需人工确认结果；勿重复派发");
     return stop("send_unconfirmed","已尝试发送但无完整回执，勿重复派发");
  }
  await task.finish({keep:[page.label]});
  return {ok:true,spaceId,driver:"ego",target,url,sent:true,filesUploaded:c.attachments.length,
     ...(target==="gemini"?{mode:c.mode,modelReadback:config.modelReadback,connectorPicked:c.connector}:{})};
 } catch {return preserve(enteredSend?"send_unconfirmed":"driver_error",enteredSend?"发送结果未知，勿重复派发":"浏览器操作未完成，已停止");}
 } catch {return preserve("driver_error","空间操作未完成");}
};
let out;
try {out=await result();} catch {out={ok:false,state:"driver_error",error:"EGO 空间操作未完成"};}
console.log(CONFIG.marker+JSON.stringify(out));
`;


type Config = Record<string,unknown>;
export function buildEgoScript(config: Config, marker: string): string {
  // A fixed program with exactly one data literal. No import/eval of client text.
  return "const CONFIG = "+JSON.stringify({...config,routes,marker})+";\nconst probe = "+DOM_PROGRAM+";\n"+DRIVER_PROGRAM;
}
export function parseEgoResult(stdout: string, stderr: string, marker: string): WebAgentResult {
  // Native EGO can forward SDK console output to stderr. Only the exact,
  // per-request nonce frame is a receipt; two frames across streams are ambiguous.
  const lines = [stdout, stderr].flatMap(stream => stream.split(/\r?\n/));
  const matches=lines.filter(l=>l.startsWith(marker));
  if(matches.length!==1) throw new Error("EGO 未返回唯一结构化回执");
  const parsed: unknown=JSON.parse(matches[0]!.slice(marker.length));
  if (!parsed || typeof parsed!=="object" || typeof (parsed as WebAgentResult).ok!=="boolean") throw new Error("无效 EGO 回执");
  const notice=lines.some(l=>l.startsWith("[ego-browser:notice]"));
  return {...(parsed as WebAgentResult), ...(notice ? {notice:"[ego-browser:notice] EGO 提示可升级，未执行升级。"}:{})};
}
type Runner=(script:string,marker:string,timeout:number)=>Promise<WebAgentResult>;
export function runEgoScript(script:string,marker:string,timeout:number,egoBin="ego-browser"): Promise<WebAgentResult> {
 return new Promise((resolve,reject)=>{
   const child=spawn(egoBin,["nodejs"],{stdio:["pipe","pipe","pipe"],shell:false});
   let stdout="",stderr="",bytes=0,reason="",kill:NodeJS.Timeout|undefined;
   function stop(msg:string){
     if(reason) return;
     reason=msg; child.kill("SIGTERM");
     kill=setTimeout(()=>{child.kill("SIGKILL");},700);
     kill.unref();
   }
   const timer=setTimeout(()=>stop("EGO 超时，执行状态未知；不要自动重发"),timeout);
   const clean=()=>{clearTimeout(timer);if(kill)clearTimeout(kill);};
   child.on("error",()=>{clean();reject(new Error("无法启动 EGO"));});
   for(const [stream,isOut] of [[child.stdout,true],[child.stderr,false]] as const) {
     stream.setEncoding("utf8");stream.on("data",(s:string)=>{
       bytes+=Buffer.byteLength(s);
       if(bytes>2*1024*1024){stop("EGO 输出超过上限");return;}
       if(isOut)stdout+=s;else stderr+=s;
     });
   }
   child.once("close",code=>{
     clean();
     if(reason||code!==0) {reject(new Error(reason||"EGO 执行失败，未核验结果"));return;}
     try{resolve(parseEgoResult(stdout,stderr,marker));}catch{reject(new Error("EGO 回执无效，未核验结果"));}
   });
   child.stdin.on("error",()=>stop("写入 EGO 失败"));child.stdin.end(script);
 });
}
export class EgoBrowserDriver implements WebAgentBrowserDriver {
  constructor(private readonly runner:Runner=runEgoScript) {}
  private async run(c:Config):Promise<WebAgentResult> {
    const marker="__WEB_AGENT_RESULT__="+randomUUID()+":";
    return this.runner(buildEgoScript(c,marker),marker,c.action==="dispatch"?120_000:30_000);
  }
  private async dispatch(target:WebAgentTarget,p:WebAgentDispatchInput) {
    if (p.target!==target) throw new Error("派发目标不一致");
    const v=await validateWebAgentDispatch(p);
    return stagedFiles(v.attachments,attachments=>this.run({...v,target,action:"dispatch",attachments}));
  }
  dispatchGemini(p:WebAgentDispatchInput){return this.dispatch("gemini",p);}
  dispatchDot(p:WebAgentDispatchInput){return this.dispatch("dot",p);}
  inspectSpace(id:number){return this.run({action:"inspect",spaceId:validateSpaceId(id)});}
  closeSpace(id:number,opts:{force?:boolean;expectedUrl?:string}={}){
    if (opts.force!==undefined && typeof opts.force!=="boolean") throw new Error("无效强制关闭参数");
    return this.run({action:"close",spaceId:validateSpaceId(id),force:opts.force===true,
       ...(opts.expectedUrl!==undefined?{expectedUrl:validateWebAgentUrl(opts.expectedUrl)}:{})});
  }
  listSpaces(){return this.run({action:"spaces"});}
}
export function createEgoWebAgentDriver():WebAgentBrowserDriver {return new EgoBrowserDriver();}
