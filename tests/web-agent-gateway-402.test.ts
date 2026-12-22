process.env.WORKBENCH_WEB_AGENT_WORKSPACES_JSON = JSON.stringify({ main: "Primary Workspace", company: "Team Workspace", imac: "NodeB Workspace" });
process.env.WORKBENCH_WEB_AGENT_DOT_URL = "https://chatgpt.com/dots/demo-dot-id";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile, truncate, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { EgoBrowserDriver, buildEgoScript, parseEgoResult, resolveWebAgentWorkspace, runEgoScript,
  validateSpaceId, validateWebAgentDispatch, validateWebAgentUrl, type WebAgentDispatchInput } from "../src/remote/web-agent-gateway.js";

const gem="https://gemini.google.com/app", dot="https://chatgpt.com/dots/example~id";
const temp:string[]=[];
async function fixtureDir(){const d=await mkdtemp(path.join(await realpath(tmpdir()),"gateway402-"));temp.push(d);return d;}
afterEach(async()=>{await Promise.all(temp.splice(0).map(p=>rm(p,{recursive:true,force:true})));});
const request=(extra:Partial<WebAgentDispatchInput>={}):WebAgentDispatchInput=>({target:"gemini",workspace:"main",prompt:"核验第一行\n第二行",...extra});

describe("bounded wire inputs",()=>{
 it.each([gem,gem+"/ab-CD_1",dot,dot+"/chat_2"] )("accepts %s",url=>expect(validateWebAgentUrl(url)).toBe(url));
 it.each(["http://gemini.google.com/app",gem+"?next=/app",gem+"#z",gem+"/../app",gem+"//a",gem+"/%2f",gem+"\n","https://extra.gemini.google.com/app","https://user@gemini.google.com/app","https://gemini.google.com:444/app","https://chatgpt.com/c/1","file:///file","https://chatgpt.com/dots/"+ "x".repeat(300)])("rejects %s",url=>expect(()=>validateWebAgentUrl(url)).toThrow());
 it("requires target match",()=>expect(()=>validateWebAgentUrl(dot,"gemini")).toThrow());
 it.each([0,-1,1.2,1000001,"1.0","01","-0",null,true])("rejects bad space %s",id=>expect(()=>validateSpaceId(id)).toThrow());
 it("space endpoints",()=>expect([validateSpaceId(1),validateSpaceId("1000000")]).toEqual([1,1000000]));
 it("rejects dot dispatch when neither url nor WORKBENCH_WEB_AGENT_DOT_URL is configured", async () => {
  const prev = process.env.WORKBENCH_WEB_AGENT_DOT_URL;
  delete process.env.WORKBENCH_WEB_AGENT_DOT_URL;
  try {
    await expect(validateWebAgentDispatch({ target: "dot", prompt: "hello" })).rejects.toThrow(/WORKBENCH_WEB_AGENT_DOT_URL/);
  } finally {
    if (prev !== undefined) process.env.WORKBENCH_WEB_AGENT_DOT_URL = prev;
  }
});
it("workspace aliases and exact custom names",()=>expect(["main","company","imac","none","Team Workspace","Research Workspace"].map(resolveWebAgentWorkspace)).toEqual(["Primary Workspace","Team Workspace","NodeB Workspace",null,"Team Workspace","Research Workspace"]));
 it.each(["", "x\nz","x".repeat(81)])("rejects malformed workspace names",async workspace=>{await expect(validateWebAgentDispatch(request({workspace}))).rejects.toThrow();});
 it("rejects model downgrade, bad modes, empty prompts and excess attachments",async()=>{
   for(const r of [request({model:"hydrogen"}),request({mode:"unknown" as "task"}),request({prompt:" "}),request({attachments:Array(9).fill("/file")}),request({url:dot})]) await expect(validateWebAgentDispatch(r)).rejects.toThrow();
 });
 it("validates ancestors, leaf, regular files, canonical spelling and 25 MiB boundary",async()=>{
   const d=await fixtureDir(),sub=path.join(d,"sub"),file=path.join(sub,"test");
   await mkdir(sub);await writeFile(file,"");await symlink(sub,path.join(d,"alias"));await symlink(file,path.join(d,"link"));
   for(const f of [path.join(d,"link"),path.join(d,"alias","test"),sub,sub+"/../sub/test","relative","/line\nbreak"])
     await expect(validateWebAgentDispatch(request({attachments:[f]}))).rejects.toThrow();
   await truncate(file,25*1024*1024);await expect(validateWebAgentDispatch(request({attachments:[file]}))).resolves.toMatchObject({attachments:[file]});
   await truncate(file,25*1024*1024+1);await expect(validateWebAgentDispatch(request({attachments:[file]}))).rejects.toThrow();
 });
});

type Opts={
 ambiguous?:boolean;prior?:boolean;ownership?:string;mode?:string;model?:string;missing?:boolean;wrongModel?:boolean;
 current?:string;redirect?:string;state?:string;noReceipt?:boolean;draft?:string;protectedTabs?:boolean;changeUrlBeforeSend?:boolean;
 realGemini?:boolean;lockedMode?:boolean;duplicateChip?:boolean;delayedEditorMs?:number;lateState?:string;closeDelayMs?:number;
 receiptDelayMs?:number;foldedReceipt?:boolean;unrelatedReceipt?:boolean;preserveDraft?:boolean;dontNavigate?:boolean;corruptDraft?:boolean;
 realDot?:boolean;dotMarkedRole?:boolean;historyText?:string;formatMarkdown?:boolean;geminiPrefix?:string;geminiRepeated?:boolean;dotEcho?:string;bareBubble?:boolean;collapseReceipt?:boolean;
 multiInputs?:boolean;ambiguousDocs?:boolean;singleFile?:boolean;staleInput?:boolean;proof?:"list"|"preview"|"wrong"|"duplicate"|"extra"|"none";
};
function browser(o:Opts={}) {
 const log:string[]=[];let url=o.current??gem,model=o.model??"neon",mode=o.mode??"chat",space=o.prior??false;
 let draft=o.draft??"",chips:string[]=[],fileNames:string[]=[],latest="",count=0,menu=false,active:unknown=null;
 let ms=0, closeAt=Infinity, receivedAt=Infinity, caretAfterChip=false;
 const selectedInputs:string[]=[];
 const makeInput=(id:string,accept:string,doc=false)=>{
   const attrs:Record<string,string>={accept};
   return {id,multiple:!o.singleFile,disabled:false,files:o.staleInput?[{name:"stale.txt"}]:[] as {name:string}[],
     getAttribute:(name:string)=>attrs[name]??null,setAttribute:(k:string,v:string)=>{attrs[k]=v;},
     closest:(sel:string)=>sel==="images-files-uploader" && doc?{}:null};
 };
 const inputs=o.multiInputs
   ? [makeInput("docs",".txt,.pdf,.jpg",true),makeInput("media","image/*,video/*"),makeInput("general",".zip,.txt",o.ambiguousDocs)]
   : [makeInput("sole","")];
 const formatMarkdown=(s:string)=>s.split("\n").map(line=>line.replace(/^\s*(?:[-*]|\d+\.)\s+/,"").replace(/`/g,"")).join("\n");
 const outUrl=o.redirect??gem+"/a-real-receipt";
 const sentPrompts:string[]=[]; const fileBodies:string[]=[];
 const el=(kind:string,name:string,attrs:Record<string,string>={},clicked?:()=>void)=>({
   kind,innerText:name,textContent:name,isConnected:true,disabled:false,
   classList:{contains:()=>false},getAttribute:(k:string)=>attrs[k]??null,hasAttribute:(k:string)=>Object.hasOwn(attrs,k),
   getClientRects:()=>[1],click:()=>{log.push("click:"+kind+":"+name);clicked?.();},
   contains:(v:unknown)=>v===editor,focus:()=>{active=editor;},closest:(s:string)=>kind==="history-alert" && s.includes(".message-content")?{}:!o.realDot && s.includes("input-area")?form:null,
   matches:(s:string)=> kind==="modelButton"?(o.realGemini?s.includes("[data-test-id=bard-mode-menu-button]"):s.includes("aria-haspopup")):
     kind==="legacy-mode"&&o.realGemini?s.includes("button.gem-segmented-button-action"):
     kind==="connector-option"?s.includes("role=menuitem"):kind==="option"?s.includes("role=option"):
     kind==="send"?s.includes("data-testid=send-button"):false,
   querySelector:(_s:string)=>null,querySelectorAll:(_s:string):unknown[]=>[],
 });
 const editor={...el("editor",""),
   matches:(s:string)=>!!o.realGemini && s.includes("rich-textarea .ql-editor") || !!o.realDot && s.includes("div.ProseMirror"),
   get parentElement():typeof form|typeof inner|null{return o.realDot?inner:null;},
   get innerText(){
     if(o.realDot)return "\n"+draft+"\n";
     if(!o.realGemini)return draft;
     return chips.length?"\uFEFF"+chips[0]+"\uFEFF "+draft+"\n":draft+"\n";
   },
   get value(){return o.realGemini||o.realDot?undefined:draft;}
 };
 const chipElements = ()=>chips.flatMap(n=>{
   if(!o.realGemini)return [el("chip",n,{"data-connector-name":n})];
   const child=el("chip-pill",n,{"data-at-mention-chip":"true","data-doc-chip-title":n});
   const parent={...el("chip-wrapper","\uFEFF"+n+"\uFEFF",{"data-chip-raw-text":"@"+n}),contains:(x:unknown)=>x===child};
   return [parent,child];
 });
 const form={
   parentElement:null,closest:()=>null,querySelector:()=>null,contains:(item:{kind?:string})=>item.kind==="send",
   querySelectorAll:(s:string)=>o.realGemini && s.includes('data-at-mention-chip="true"') && s.includes("data-chip-raw-text")?
    chipElements():!o.realGemini&&s.includes("connector")?chipElements():
      s.includes("file-pill") && !o.realDot ? fileNames.map(n=>el("file",n)) :
      s.includes("img[alt]") && o.realDot ? fileNames.flatMap(n=>{
        const leaf=el("preview","",{alt:n});return [{...el("card","",{title:n}),contains:(x:unknown)=>x===leaf},leaf];
      }):[]
 };
 const inner={parentElement:form,closest:()=>null,querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
 const controls=()=>{
   const state=o.state ?? (ms>=600 && ms<(o.delayedEditorMs??0)?o.lateState:undefined);
   return [
   ...(!o.lockedMode?["chat","task"].map(n=>el("legacy-mode",n==="chat"?(o.realGemini?"对话":"Chat"):(o.realGemini?"任务":"Task"),
     {"aria-pressed":String(mode===n),"aria-label":""},()=>{mode=n;})):[]),
   ...(o.realGemini?[el("sidebar","…",{"aria-label":"“任务 401…”的更多选项"}),el("sidebar","任务",{"aria-label":"任务"})]:[]),
   el("modelButton",o.realGemini?(model[0]!.toUpperCase()+model.slice(1)):"Gemini 4 "+model,
     o.realGemini?{"data-test-id":"bard-mode-menu-button","aria-label":"打开模式选择器，当前模式为“"+model+"”","aria-haspopup":"true"}:{"aria-haspopup":"menu"},
     ()=>{menu=true;}),
   ...(menu?["carbon","neon"].map(n=>el("option",n,{},()=>{if(!o.wrongModel)model=n;menu=false;})):[]),
   ...(draft==="@Workspace"&&!o.missing?["Team Workspace","NodeB Workspace","Primary Workspace"].map(n=>el("connector-option",n,{},()=>{
     chips=o.duplicateChip?[n,n]:[n];draft="";active=null;caretAfterChip=false;
   })):[]),
   el("send",o.realGemini?"发送":"Send",{},()=>{
     sentPrompts.push(draft);
     latest=o.unrelatedReceipt?"Another unrelated outgoing query which was not submitted by this invocation at all":o.foldedReceipt?draft.slice(0,100)+"… 展开全文":draft;
     if(o.collapseReceipt)latest=latest.replace(/\s+/g," ");
     if(o.geminiPrefix)latest=o.geminiPrefix+latest+(o.geminiRepeated?" "+o.geminiPrefix+draft:"");
     if(!o.noReceipt)receivedAt=ms+(o.receiptDelayMs??0);
     if(!o.preserveDraft){draft="";chips=[];fileNames=[];for(const input of inputs)input.files=[];}
     if(url===gem&&!o.dontNavigate)url=outUrl;
   }),
   ...(state==="auth_required"?[el("login","Sign in")]:state==="needs_approval"?[el("permission","Always allow")]:state==="running"?[el("stop","Stop generating")]:[]),
  ];
 };
 const document={
   querySelector:(sel:string)=>sel.startsWith("[data-message-author-role]") && (!o.realDot || o.dotMarkedRole)?{}:null,
   createRange:()=>({selectNodeContents:(x:unknown)=>{expect(x).toBe(editor);},collapse:(toStart:boolean)=>{expect(toStart).toBe(false);}}),
   get activeElement(){return active;},querySelectorAll:(s:string)=>{
     if(s==="input[type=file]")return inputs;
     if(s.startsWith("[role=alert],") && o.historyText)return [el("history-alert","CAPTCHA / 验证码 / rate limit")];
     if(s.startsWith(".message-content .message-bubble")){
       const bubble=(kind:string,value:string)=>{
         const child=el("message-text",value);
         return {...el(kind,o.bareBubble?value:"bubble label: "+value),querySelectorAll:(sel:string)=>sel===".message-text" && !o.bareBubble?[child]:[]};
       };
       const bubbles=o.historyText?[bubble("historical",o.historyText)]:[];
       if(ms>=receivedAt){bubbles.push(bubble("new-dot-bubble",latest));if(o.dotEcho)bubbles.push(bubble("agent-bubble",o.dotEcho));}
       return bubbles;
     }
     if(s.startsWith("user-query,") || s.startsWith("[data-message-author-role=user]")){
       if(o.realDot)return [];
       if(ms>=receivedAt)count=1;return Array.from({length:count},()=>el("user",latest));
     }
     if(s.startsWith("button,"))return controls();
     if(s.includes("#prompt-textarea"))return ms>=(o.delayedEditorMs??0)?[editor]:[];return [];
   },
 };
 const sandbox:Record<string,unknown>={
  document, window:{getSelection:()=>({removeAllRanges:()=>{},addRange:()=>{log.push("caret:end");caretAfterChip=true;}})},
  location:{get href(){return url;}},getComputedStyle:()=>({visibility:"visible"}),
  listTaskSpaces:async()=>{log.push("list");return space&&ms<closeAt?[{id:7,name:"Test",ownership:o.ownership??"user",active:true}]:[];},
  Date:{now:()=>ms},setTimeout:(f:()=>void,delay:number)=>{ms+=delay;f();}, console:{log:(_s:string)=>{}},
 };
 const page={label:"p1",goto:async(u:string)=>{log.push("goto");url=o.redirect?.includes("accounts.google.com")?o.redirect:u;},
   evaluate:async(fn:(p:unknown)=>unknown,p:{key?:string})=>{if(o.changeUrlBeforeSend && p.key==="send")url=dot;return fn(p);},
   keyboard:{type:async(v:string)=>{expect(v).toBe("@Workspace");expect(active).toBe(editor);log.push("type");draft+=v;},
     paste:async(v:string)=>{
       expect(v).not.toBe("@Workspace");expect(active).toBe(editor);
       if(chips.length)expect(caretAfterChip).toBe(true);
       log.push("paste");draft+=o.corruptDraft?v.replace(/\n+/g," "):o.formatMarkdown?formatMarkdown(v):v;
     }},
   url:async()=>url,setInputFiles:async(s:string,names:string[])=>{
     log.push("upload");
     const marker=s.match(/data-workbench-file-input="([^"]+)"/)?.[1];
     const matched=inputs.filter(input=>input.getAttribute("data-workbench-file-input")===marker);
     expect(matched).toHaveLength(1);
     const input=matched[0]!;
     selectedInputs.push(input.id);
     const base=names.map(f=>path.basename(f));
     for(const f of names)fileBodies.push(await readFile(f,"utf8"));
     if(o.proof==="list")input.files=base.map(name=>({name}));
     else if(o.proof==="wrong")input.files=[{name:"wrong.exe"}];
     else if(o.proof==="duplicate")fileNames=[...base,base[0]!];
     else if(o.proof==="extra")fileNames=[...base,"unrequested.csv"];
     else if(o.proof!=="none")fileNames=base;
   }
 };
 const task={spaceId:7,page:()=>page,adopt:async()=>{log.push("adopt");return page;},tabs:async()=>Array.from({length:o.ambiguous?2:1},()=>({page,url,openedBy:"agent"})),
   handOff:async()=>{log.push("handoff");},finish:async({keep}:{keep:string[]})=>{log.push("finish:"+keep.join());if(!keep.length&&!o.protectedTabs)closeAt=ms+(o.closeDelayMs??0);}};
 for(const key of ["taskSpace","claimTaskSpace","takeOverTaskSpace"]){sandbox[key]=async()=>{log.push(key);space=true;return task;};}
 const driver=new EgoBrowserDriver(async(script,marker,ms)=>{
   expect([30_000,120_000]).toContain(ms);let line="";sandbox.console={log:(s:string)=>{line+=s+"\n";}};
   await vm.runInNewContext("(async()=>{"+script+"})()",sandbox);
   return parseEgoResult(line,"",marker);
 });
 return {driver,log,sentPrompts,fileBodies,selectedInputs,elapsed:()=>ms};
}

describe("fixed EGO program with local SDK and DOM fixtures",()=>{
 it("new Gemini: task switch, explicit Carbon verified, exact chip, literal multiline prompt, outbound receipt",async()=>{
   const f=browser(),p=request({model:"carbon",workspace:"main",prompt:"多行\n\`quotes\` \${literal} \\\\ and ';"});
   const r=await f.driver.dispatchGemini(p);
   expect(r).toMatchObject({ok:true,sent:true,spaceId:7,url:gem+"/a-real-receipt",mode:"task",modelReadback:"carbon",connectorPicked:"Primary Workspace"});
   expect(f.sentPrompts).toEqual([p.prompt]);expect(f.log.at(-1)).toBe("finish:p1");
 });
 it("covers Quill BOM and nested chips, native mention typing, real menu button and timed SPA mount",async()=>{
   const f=browser({realGemini:true,delayedEditorMs:11_750,model:"neon"});
   const p=request({model:"carbon",prompt:"第一行\n\n保留第二个换行 ",workspace:"main"});
   expect(await f.driver.dispatchGemini(p)).toMatchObject({ok:true,mode:"task",modelReadback:"carbon",connectorPicked:"Primary Workspace"});
   expect(f.elapsed()).toBe(11_750);
   expect(f.log).toEqual(expect.arrayContaining(["click:legacy-mode:任务","click:modelButton:Neon","click:connector-option:Primary Workspace","type","caret:end","paste"]));
   expect(f.log.indexOf("caret:end")).toBeLessThan(f.log.indexOf("paste"));
   expect(f.sentPrompts).toEqual([p.prompt]);
 });
 it("waits 20s at most for the native editor and stops immediately for a late confirmation card",async()=>{
   const f=browser({realGemini:true,delayedEditorMs:21_000});
   expect(await f.driver.dispatchGemini(request())).toMatchObject({ok:false,state:"not_verified"});
   expect(f.elapsed()).toBe(20_000);expect(f.sentPrompts).toEqual([]);
   const h=browser({realGemini:true,delayedEditorMs:10_000,lateState:"needs_approval"});
   expect(await h.driver.dispatchGemini(request())).toMatchObject({ok:false,state:"needs_approval"});
   expect(h.elapsed()).toBe(750);expect(h.log.at(-1)).toBe("handoff");expect(h.sentPrompts).toEqual([]);
 });
 it("allows exact continuation with locked mode, not an unselected visible mode",async()=>{
   const f=browser({prior:true,realGemini:true,current:gem+"/existing",lockedMode:true});
   expect(await f.driver.dispatchGemini(request({spaceId:7,workspace:"none"}))).toMatchObject({ok:true,sent:true});
   expect(f.log).not.toContain("click:legacy-mode:任务");
   const mismatch=browser({prior:true,realGemini:true,current:gem+"/existing",mode:"chat"});
   expect(await mismatch.driver.dispatchGemini(request({spaceId:7,workspace:"none"}))).toMatchObject({ok:false,state:"mode_mismatch"});
   expect(mismatch.sentPrompts).toEqual([]);
 });
 it("refuses 2 real chips even if they have the same name or only interior newline evidence differs",async()=>{
   const duplicate=browser({realGemini:true,duplicateChip:true});
   expect(await duplicate.driver.dispatchGemini(request())).toMatchObject({ok:false,state:"connector_missing"});
   expect(duplicate.sentPrompts).toEqual([]);
   const corrupt=browser({realGemini:true,corruptDraft:true});
   expect(await corrupt.driver.dispatchGemini(request({prompt:"第一行\n\n第二行"}))).toMatchObject({ok:false,state:"draft_conflict"});
   expect(corrupt.sentPrompts).toEqual([]);
 });
 it("accepts a new correlated folded Gemini query up to 12s later in a continuation",async()=>{
   const f=browser({realGemini:true,current:gem+"/existing",prior:true,mode:"task",foldedReceipt:true,receiptDelayMs:11_750});
   const p=request({prompt:"Submitted heading and a precise opening phrase.\n\n"+"A lengthy email body about this task. ".repeat(10),workspace:"none",spaceId:7});
   expect(await f.driver.dispatchGemini(p)).toMatchObject({ok:true,url:gem+"/existing",sent:true});
   expect(f.elapsed()).toBe(11_750);expect(f.sentPrompts).toEqual([p.prompt]);
 });
 it("requires a correlated new query or a settled empty composer at a new same-origin Gemini URL",async()=>{
   const linked=browser({realGemini:true,noReceipt:true});
   expect(await linked.driver.dispatchGemini(request())).toMatchObject({ok:true,url:gem+"/a-real-receipt",sent:true});
   expect(linked.elapsed()).toBe(250);
   for(const opts of [{unrelatedReceipt:true},{noReceipt:true,preserveDraft:true},{noReceipt:true,dontNavigate:true},
       {noReceipt:true,redirect:dot},{noReceipt:true,redirect:gem+"/%2Fother"}]){
     const f=browser({realGemini:true,...opts});
     expect(await f.driver.dispatchGemini(request())).toMatchObject({ok:false,state:"send_unconfirmed"});
     expect(f.sentPrompts).toHaveLength(1);
     expect(f.elapsed()).toBe(opts.redirect?0:12_000);
   }
 });
 it("allows up to 2s for EGO's list cache to reflect close without retrying finish",async()=>{
   const f=browser({prior:true,closeDelayMs:600});
   expect(await f.driver.closeSpace(7)).toMatchObject({ok:true,closed:true});
   expect(f.elapsed()).toBe(600);
   expect(f.log.filter(l=>l==="finish:")).toHaveLength(1);
   const p=browser({prior:true,protectedTabs:true});
   expect(await p.driver.closeSpace(7)).toMatchObject({ok:false,state:"protected_tabs"});
   expect(p.elapsed()).toBe(2000);
   expect(p.log.filter(l=>l==="finish:")).toHaveLength(1);
 });
 it("existing exact page claims and adopts without navigation",async()=>{
   const f=browser({prior:true,current:gem+"/abc",mode:"task",model:"carbon"});
   expect(await f.driver.dispatchGemini(request({spaceId:7,workspace:"none"}))).toMatchObject({ok:true,url:gem+"/abc",modelReadback:"carbon"});
   expect(f.log).toContain("claimTaskSpace");expect(f.log).toContain("adopt");expect(f.log).not.toContain("goto");
 });
 it("closed space may resume only with explicit known URL",async()=>{
   const f=browser({mode:"task"});expect(await f.driver.dispatchGemini(request({spaceId:7}))).toMatchObject({ok:false,state:"closed"});
   expect(await f.driver.dispatchGemini(request({spaceId:7,url:gem+"/previous"}))).toMatchObject({ok:true,url:gem+"/previous"});
 });
 it("explicit URL mismatch, changed origin or downgrade cannot send",async()=>{
   for(const [o,p] of [[{prior:true,current:gem+"/other"},request({spaceId:7,url:gem+"/wanted"})],
     [{wrongModel:true},request({model:"carbon"})],[{changeUrlBeforeSend:true},request()]] as const){
       const f=browser(o);expect((await f.driver.dispatchGemini(p)).ok).toBe(false);expect(f.sentPrompts).toHaveLength(0);
   }
 });
 it("requires exact real chip and never sends literal @Workspace",async()=>{
    for(const [o,p] of [[{missing:true},request()],[{},request({workspace:"Space"})]] as const){
      const f=browser(o);expect(await f.driver.dispatchGemini(p)).toMatchObject({ok:false,state:"connector_missing"});expect(f.sentPrompts).toEqual([]);
    }
 });
 it.each(["auth_required","needs_approval","running"])("dispatch stops on %s",async state=>{
    const f=browser({state});expect(await f.driver.dispatchGemini(request())).toMatchObject({ok:false,state});
    expect(f.sentPrompts).toEqual([]);expect(f.log.includes("handoff")).toBe(state!=="running");expect(f.log.some(l=>l.startsWith("click"))).toBe(false);
 });
 it("login redirect hands off before uploading or typing",async()=>{
   const f=browser({redirect:"https://accounts.google.com/signin"});expect(await f.driver.dispatchGemini(request())).toMatchObject({ok:false,state:"auth_required"});
   expect(f.log).toContain("handoff");expect(f.log).not.toContain("paste");
 });
 it("never sends over a user's draft; never retries ambiguous sent message",async()=>{
   const d=browser({draft:"user draft"});expect(await d.driver.dispatchGemini(request())).toMatchObject({ok:false,state:"draft_conflict"});expect(d.sentPrompts).toHaveLength(0);
   const m=browser({noReceipt:true,dontNavigate:true});expect(await m.driver.dispatchGemini(request())).toMatchObject({ok:false,state:"send_unconfirmed"});expect(m.sentPrompts).toHaveLength(1);
 });
 it("Dot ordered uploads from private copies + delivery receipt",async()=>{
   const d=await fixtureDir(), files=["一.txt","two.txt"].map(n=>path.join(d,n));await Promise.all(files.map((n,i)=>writeFile(n,"A"+i)));
   const f=browser();expect(await f.driver.dispatchDot(request({target:"dot",url:dot,attachments:files}))).toMatchObject({ok:true,filesUploaded:2,sent:true,url:dot});
   expect(f.fileBodies).toEqual(["A0","A1"]);expect(f.log.indexOf("upload")).toBeLessThan(f.log.indexOf("paste"));
 });
 it("uses real Dot bubble delta and preserves ProseMirror lines without treating a history h1 as auth",async()=>{
   const p=request({target:"dot",url:dot,prompt:"CAPTCHA is historical\n- first \x60code\x60\n\n2. second item"});
   const f=browser({realDot:true,formatMarkdown:true,historyText:p.prompt});
   expect(await f.driver.dispatchDot(p)).toMatchObject({ok:true,sent:true,url:dot});
   expect(f.sentPrompts).toEqual(["CAPTCHA is historical\nfirst code\n\nsecond item"]);
   const lost=browser({realDot:true,corruptDraft:true,historyText:p.prompt});
   expect(await lost.driver.dispatchDot(p)).toMatchObject({ok:false,state:"draft_conflict"});
   expect(lost.sentPrompts).toEqual([]);
   for(const options of [{noReceipt:true},{dotMarkedRole:true}]){
     const unverifiable=browser({realDot:true,historyText:p.prompt,...options});
     expect(await unverifiable.driver.dispatchDot(p)).toMatchObject({ok:false,state:"send_unconfirmed"});
     expect(unverifiable.sentPrompts).toHaveLength(1);
   }
 });
 it("falls back to a bare Dot bubble but does not certify a collapsed multiline receipt",async()=>{
   const p=request({target:"dot",url:dot,prompt:"First exact line\nSecond exact line"});
   const bare=browser({realDot:true,bareBubble:true});
   expect(await bare.driver.dispatchDot(p)).toMatchObject({ok:true,sent:true});
   const collapsed=browser({realDot:true,collapseReceipt:true});
   expect(await collapsed.driver.dispatchDot(p)).toMatchObject({ok:false,state:"send_unconfirmed"});
   expect(collapsed.sentPrompts).toEqual([p.prompt]);
 });
 it("confirms a folded Dot receipt only with a new correlated bubble",async()=>{
   const p=request({target:"dot",url:dot,prompt:"One carefully identified long submitted message title\n- Details for this task described in the paragraph that follows.\n\n"+"Additional context. ".repeat(15)});
   const f=browser({realDot:true,formatMarkdown:true,foldedReceipt:true,dotEcho:"The assistant has already started replying."});
   expect(await f.driver.dispatchDot(p)).toMatchObject({ok:true,sent:true});
   const unrelated=browser({realDot:true,unrelatedReceipt:true,dotEcho:p.prompt});
   expect(await unrelated.driver.dispatchDot(p)).toMatchObject({ok:false,state:"send_unconfirmed"});
   expect(unrelated.sentPrompts).toHaveLength(1);
 });
 it.each(["你说 @Primary Workspace ","You said Primary Workspace ","你说 ","@Primary Workspace "])("recognizes anchored Gemini receipt prefix %s in an existing thread",async geminiPrefix=>{
   const f=browser({realGemini:true,prior:true,current:gem+"/existing",mode:"task",geminiPrefix});
   expect(await f.driver.dispatchGemini(request({spaceId:7,prompt:"请审查独立工作树\n- 逐项核验附件"}))).toMatchObject({ok:true,sent:true,url:gem+"/existing"});
 });
 it("matches Gemini folded and expanded representations with repeated anchored labels",async()=>{
   const f=browser({realGemini:true,prior:true,current:gem+"/existing",mode:"task",geminiPrefix:"You said @Primary Workspace ",geminiRepeated:true,foldedReceipt:true});
   const p=request({spaceId:7,prompt:"The long prompt is independently identifiable.\n"+"Several precise requirements and lines of rationale. ".repeat(10)});
   expect(await f.driver.dispatchGemini(p)).toMatchObject({ok:true,sent:true,url:gem+"/existing"});
 });
 it("proves Dot uploads independently in deep previews or the marked input's FileList",async()=>{
   const d=await fixtureDir(),files=["one.txt","two.pdf"].map(n=>path.join(d,n));await Promise.all(files.map(n=>writeFile(n,n)));
   const p=request({target:"dot",url:dot,attachments:files});
   for(const proof of ["preview","list"] as const){
     const f=browser({realDot:true,proof});
     expect(await f.driver.dispatchDot(p)).toMatchObject({ok:true,sent:true,filesUploaded:2});
     expect(f.selectedInputs).toEqual(["sole"]);
   }
   for(const proof of ["wrong","duplicate","extra","none"] as const){
     const f=browser({realDot:true,proof});
     expect(await f.driver.dispatchDot(p)).toMatchObject({ok:false,state:"upload_unverified"});
     expect(f.sentPrompts).toEqual([]);
   }
   const stale=browser({realDot:true,staleInput:true});
   expect(await stale.driver.dispatchDot(p)).toMatchObject({ok:false,state:"upload_unverified"});
   expect(stale.selectedInputs).toEqual([]);
 });
 it("routes media, document and mixed attachments only to the unique correct Gemini input",async()=>{
   const d=await fixtureDir(),files=["fig.PNG","clip.webm","proof.md"].map(n=>path.join(d,n));await Promise.all(files.map(n=>writeFile(n,n)));
   for(const [attachments,chosen] of [[files.slice(0,2),"media"],[files.slice(-1),"docs"],[files,"docs"]] as const){
     const f=browser({realGemini:true,multiInputs:true,proof:"list"});
     expect(await f.driver.dispatchGemini(request({attachments}))).toMatchObject({ok:true,sent:true,filesUploaded:attachments.length});
     expect(f.selectedInputs).toEqual([chosen]);
     expect(f.fileBodies).toEqual(attachments);
   }
   for(const opts of [{ambiguousDocs:true},{singleFile:true}]){
     const unsafe=browser({realGemini:true,multiInputs:true,...opts});
     expect(await unsafe.driver.dispatchGemini(request({attachments:files}))).toMatchObject({ok:false,state:"upload_unverified"});
     expect(unsafe.selectedInputs).toEqual([]);
   }
 });
 it("binds Darwin real /tmp and /var spelling without admitting user symlinks",async()=>{
   const systemTmp=await realpath("/tmp");
   const d=await mkdtemp(path.join(systemTmp,"402-fix1-"));temp.push(d);
   const short=path.join("/tmp",path.basename(d)), file=path.join(short,"proof.txt");
   await writeFile(file,"proof");
   const physical=path.join(d,"proof.txt");
   await symlink(physical,path.join(d,"leaf-link"));
   await mkdir(path.join(d,"parent"));
   await writeFile(path.join(d,"parent","data"),"content");
   await symlink(path.join(d,"parent"),path.join(d,"parent-link"));
   for(const f of [file,physical])await expect(validateWebAgentDispatch(request({attachments:[f]}))).resolves.toMatchObject({attachments:[f]});
   for(const bad of [path.join(short,"leaf-link"),path.join(short,"parent-link","data")])
     await expect(validateWebAgentDispatch(request({attachments:[bad]}))).rejects.toThrow();
   if(process.platform==="darwin"){
     const standard=await fixtureDir();
     if(standard.startsWith("/private/var/")){
       await writeFile(path.join(standard,"standard.txt"),"profileless");
       const viaVar=path.join(standard.slice("/private".length),"standard.txt");
       await expect(validateWebAgentDispatch(request({attachments:[viaVar]}))).resolves.toMatchObject({attachments:[viaVar]});
     }
   }
   const driver=browser({realDot:true,proof:"list"});
   expect(await driver.driver.dispatchDot(request({target:"dot",url:dot,attachments:[file]}))).toMatchObject({ok:true,sent:true});
   expect(driver.fileBodies).toEqual(["proof"]);
 });
 it.each(["auth_required","needs_approval","running","idle_or_done"])("read-only inspect: %s",async state=>{
   const f=browser({prior:true,current:dot,state});expect(await f.driver.inspectSpace(7)).toMatchObject({ok:true,exists:true,state});
   expect(f.log).toEqual(["list","claimTaskSpace","adopt","finish:p1"]);expect(f.sentPrompts).toHaveLength(0);
 });
 it("hands-off inspection/dispatch/non-force close never claim user's space",async()=>{
   const f=browser({prior:true,ownership:"agentDelegatedToUser"});
   expect(await f.driver.inspectSpace(7)).toMatchObject({ok:true,state:"handed_off"});expect(await f.driver.closeSpace(7)).toMatchObject({ok:false,state:"handed_off"});
   expect(await f.driver.dispatchGemini(request({spaceId:7}))).toMatchObject({ok:false,state:"handed_off"});expect(f.log).toEqual(["list","list","list"]);
   expect(await f.driver.closeSpace(7,{force:true})).toMatchObject({ok:true,closed:true});expect(f.log).toContain("takeOverTaskSpace");
 });
 it("handles absent, URL mismatch and protected tabs without false proof of closure",async()=>{
   const f=browser();expect(await f.driver.inspectSpace(7)).toMatchObject({ok:true,state:"closed"});expect(await f.driver.closeSpace(7)).toMatchObject({ok:true,alreadyClosed:true});
   const m=browser({prior:true,current:dot});expect(await m.driver.closeSpace(7,{expectedUrl:gem})).toMatchObject({ok:false,state:"url_mismatch"});expect(m.log).not.toContain("finish:");expect(m.log.at(-1)).toBe("handoff");
   const g=browser({prior:true,protectedTabs:true});expect(await g.driver.closeSpace(7)).toMatchObject({ok:false,closed:false,state:"protected_tabs"});
 });
 it("ambiguous inspection returns control without adopting or closing any tab",async()=>{
   const f=browser({prior:true,ambiguous:true});expect(await f.driver.inspectSpace(7)).toMatchObject({ok:false,state:"ambiguous_tabs"});
   expect(f.log).toEqual(["list","claimTaskSpace","handoff"]);
 });
 it("lists metadata without accessing tabs",async()=>{
   const f=browser({prior:true});expect(await f.driver.listSpaces()).toMatchObject({ok:true,spaces:[{id:7,ownership:"user"}]});expect(f.log).toEqual(["list"]);
 });
});
describe("transport",()=>{
 it("keeps notice without copying arbitrary logs; rejects ambiguity",()=>{
   const marker="__WEB_AGENT_RESULT__=abc:";expect(parseEgoResult("noise\n"+marker+'{"ok":true}\n',"[ego-browser:notice] secret",marker)).toEqual({ok:true,notice:"[ego-browser:notice] EGO 提示可升级，未执行升级。"});
   expect(()=>parseEgoResult("noise","",marker)).toThrow();expect(()=>parseEgoResult([1,2].map(()=>marker+'{"ok":true}').join("\n"),"",marker)).toThrow();
 });
 it("native EGO stderr console frame is accepted but a duplicate across both streams is rejected",()=>{
   const marker="__WEB_AGENT_RESULT__=nonce:";
   const frame=marker+'{"ok":true,"spaces":[]}';
   expect(parseEgoResult("unwrapped log", "[ego-browser:notice] update\r\n"+frame+"\r\n",marker))
     .toMatchObject({ok:true,spaces:[],notice:expect.stringContaining("[ego-browser:notice]")});
   expect(()=>parseEgoResult(frame,frame,marker)).toThrow();
   expect(()=>parseEgoResult("", "arbitrary prefix "+frame,marker)).toThrow();
 });
 it("config remains data even with delimiters/newlines",()=>{
   const prompt="\`quote\` \${a}\n' \\\\ ";const script=buildEgoScript({prompt},"marker");const line=script.split("\n")[0]!;
   expect(JSON.parse(line.slice("const CONFIG = ".length,-1)).prompt).toBe(prompt);
 });
 it("real spawn fixture receives stdin via nodejs arg; timeout terminates",async()=>{
   const d=await fixtureDir(),bin=path.join(d,"fixture");await writeFile(bin,"#!"+process.execPath+"\nprocess.stdin.resume();process.stdin.on('end',()=>console.error(process.argv[2]==='nodejs'?'MARK={\"ok\":true}':'bad'));",{mode:0o700});
   expect(await runEgoScript("literal","MARK=",3000,bin)).toEqual({ok:true});
   await writeFile(bin,"#!"+process.execPath+"\nprocess.on('SIGTERM',()=>{});setInterval(()=>{},1000)");
   await expect(runEgoScript("literal","MARK=",200,bin)).rejects.toThrow("超时");
 });
});
