"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { User } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { clearOpenRouterApiKey, finishOpenRouterOAuth, getOpenRouterApiKey, initiateOpenRouterOAuth } from "@/lib/openrouter-auth";

type Model = { id:string; plan?:"free"|"pro"; name:string; maker:string; tag:string; task:string; note?:string; category?:"chat"|"code"|"both"; configured?:boolean; github?:string };
type Message = { role:"user"|"assistant"; content:string; imageUrl?:string; imageSize?:number; modelUsed?:string; modelProfile?:string; modelProvider?:string; fallbackAttempted?:boolean };
type ChatHistoryItem = { id:string; title:string; messages:Message[]; updatedAt:number };
type ImageAttachment = { dataUrl:string; name:string; size:number };

const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
async function prepareImage(file:File):Promise<ImageAttachment>{
  const allowed = ["image/png","image/jpeg","image/webp","image/gif"];
  if(!allowed.includes(file.type)) throw new Error("Use a PNG, JPEG, WebP, or GIF image.");
  if(file.size>20*1024*1024) throw new Error("That image is too large to process. Choose an image under 20 MB.");
  const bitmap = await createImageBitmap(file);
  let scale = Math.min(1,2048/Math.max(bitmap.width,bitmap.height));
  const canvas=document.createElement("canvas");
  let blob:Blob|null=null;
  try {
    for(let attempt=0;attempt<9;attempt++){
      canvas.width=Math.max(1,Math.round(bitmap.width*scale));
      canvas.height=Math.max(1,Math.round(bitmap.height*scale));
      const context=canvas.getContext("2d");
      if(!context) throw new Error("Your browser could not process this image.");
      context.drawImage(bitmap,0,0,canvas.width,canvas.height);
      const quality=Math.max(.42,.86-attempt*.055);
      blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,"image/webp",quality));
      if(blob&&blob.size<=MAX_UPLOAD_BYTES) break;
      scale*=.82;
    }
  } finally {
    bitmap.close();
  }
  if(!blob||blob.size>MAX_UPLOAD_BYTES) throw new Error("Could not compress this image below 3 MB. Try a smaller image.");
  const dataUrl=await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(new Error("Could not read the image."));reader.readAsDataURL(blob!);});
  return {dataUrl,name:file.name,size:blob.size};
}
const starters = ["Build me a responsive website","Explain this code and fix the bugs","Create a React component","Help me plan my next project"];
function renderInline(text:string) {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g);
  return tokens.map((token,index)=>{
    if(token.startsWith("`")&&token.endsWith("`")) return <code className="inline-code" key={index}>{token.slice(1,-1)}</code>;
    if(token.startsWith("**")&&token.endsWith("**")) return <strong key={index}>{token.slice(2,-2)}</strong>;
    if(token.startsWith("*")&&token.endsWith("*")) return <em key={index}>{token.slice(1,-1)}</em>;
    const link=token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if(link) return <a key={index} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a>;
    return token;
  });
}
function renderMessageContent(content:string) {
  const lines=content.replace(/\r\n/g,"\n").split("\n");
  const blocks:React.ReactNode[]=[];
  let paragraph:string[]=[];
  let list:{ordered:boolean;items:string[]}={ordered:false,items:[]};
  const flushParagraph=()=>{if(paragraph.length){blocks.push(<p className="message-paragraph" key={blocks.length}>{renderInline(paragraph.join(" "))}</p>);paragraph=[];}};
  const flushList=()=>{if(list.items.length){const items=list.items;const ordered=list.ordered;const ListTag=ordered?"ol":"ul";blocks.push(<ListTag className="message-list" key={blocks.length}>{items.map((item,index)=><li key={index}>{renderInline(item)}</li>)}</ListTag>);list={ordered:false,items:[]};}};
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(line.trim().startsWith("```")){
      flushParagraph();flushList();
      const language=line.trim().slice(3).trim()||"CODE";
      const code:string[]=[];i++;
      while(i<lines.length&&!lines[i].trim().startsWith("```")){code.push(lines[i]);i++;}
      const source=code.join("\n");
      blocks.push(<div className="code-block" key={blocks.length}><div className="code-block-head"><span><i/> {language.toUpperCase()}</span><button type="button" onClick={()=>navigator.clipboard?.writeText(source)}>COPY CODE</button></div><pre><code>{source}</code></pre></div>);
      continue;
    }
    const heading=line.match(/^(#{1,3})\s+(.+)$/);
    if(heading){flushParagraph();flushList();const level=heading[1].length;const text=renderInline(heading[2]);if(level===1)blocks.push(<h3 className="message-heading" key={blocks.length}>{text}</h3>);else if(level===2)blocks.push(<h4 className="message-heading" key={blocks.length}>{text}</h4>);else blocks.push(<h5 className="message-heading" key={blocks.length}>{text}</h5>);continue;}
    const bullet=line.match(/^\s*[-*+]\s+(.+)$/);
    const numbered=line.match(/^\s*\d+[.)]\s+(.+)$/);
    if(bullet||numbered){flushParagraph();const ordered=Boolean(numbered);if(list.items.length&&list.ordered!==ordered)flushList();list.ordered=ordered;list.items.push((bullet||numbered)![1]);continue;}
    if(/^\s*>\s?/.test(line)){flushParagraph();flushList();blocks.push(<blockquote className="message-quote" key={blocks.length}>{renderInline(line.replace(/^\s*>\s?/,""))}</blockquote>);continue;}
    if(!line.trim()){flushParagraph();flushList();continue;}
    flushList();paragraph.push(line.trim());
  }
  flushParagraph();flushList();
  return <>{blocks}</>;
}
export default function Home() {
  const [models,setModels] = useState<Model[]>([]);
  const [gatewayReady,setGatewayReady] = useState(false);
  const [model,setModel] = useState("slot-1-basic");
  const [mode,setMode] = useState<"chat"|"code">("chat");
  const [messages,setMessages] = useState<Message[]>([]);
  const [input,setInput] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [listening,setListening] = useState(false);
  const [speaking,setSpeaking] = useState(false);
  const [sidebar,setSidebar] = useState(false);
  const [history,setHistory] = useState<ChatHistoryItem[]>([]);
  const [currentChatId,setCurrentChatId] = useState("");
  const [attachment,setAttachment] = useState<ImageAttachment|null>(null);
  const [dailyUsage,setDailyUsage] = useState(0);
  const [proTool,setProTool] = useState<"none"|"search"|"research"|"image"|"files"|"voice"|"projects">("none");
  const [proExpanded,setProExpanded] = useState(true);
  const [modelProgress,setModelProgress] = useState("");
  const [accountOpen,setAccountOpen] = useState(false);
  const [authMode,setAuthMode] = useState<"signin"|"signup">("signin");
  const [authEmail,setAuthEmail] = useState("");
  const [authPassword,setAuthPassword] = useState("");
  const [authName,setAuthName] = useState("");
  const [authBusy,setAuthBusy] = useState(false);
  const [authMessage,setAuthMessage] = useState("");
  const [authUser,setAuthUser] = useState<User|null>(null);
  const [openrouterConnected,setOpenrouterConnected] = useState(false);
  const [openrouterBusy,setOpenrouterBusy] = useState(false);
  const [proActive,setProActive] = useState(false);
  const [proBusy,setProBusy] = useState(false);
  const [proMessage,setProMessage] = useState("");
  const [checkoutOpen,setCheckoutOpen] = useState(false);
  const [giftCardBrand,setGiftCardBrand] = useState<"PlayStation"|"Amazon"|"Xbox">("PlayStation");
  const [giftCardCurrency,setGiftCardCurrency] = useState<"CAD"|"USD">("CAD");
  const [walletAddress,setWalletAddress] = useState("");
  const [walletBusy,setWalletBusy] = useState(false);
  const [checkoutBusy,setCheckoutBusy] = useState(false);
  const dailyLimit = 20;
  const usageKey = `krushy-usage-${new Date().toISOString().slice(0,10)}`;
  const [compressing,setCompressing] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const selected = useMemo(()=>models.find(m=>m.id===model),[models,model]);
  const activeModels = useMemo(()=>models,[models]);
  function changeMode(next:"chat"|"code"){setMode(next);const current=models.find(m=>m.id===model);if(current&&current.category!=="both"&&current.category!==next){const best=models.find(m=>m.category===next&&m.configured);setModel(best?.id||models.find(m=>m.plan==="free"&&m.configured)?.id||"");}}
  useEffect(()=>{setOpenrouterConnected(Boolean(getOpenRouterApiKey()));const code=new URLSearchParams(window.location.search).get("code");if(code&&sessionStorage.getItem("krushy_openrouter_code_verifier")){setOpenrouterBusy(true);finishOpenRouterOAuth(code).then(()=>{setOpenrouterConnected(true);window.location.replace(window.location.pathname);}).catch(e=>setError(e instanceof Error?e.message:"AI access sign-in failed.")).finally(()=>setOpenrouterBusy(false));}const supabase=getSupabaseBrowserClient();if(!supabase)return;supabase.auth.getUser().then(({data})=>setAuthUser(data.user));refreshProStatus();const {data:{subscription}}=supabase.auth.onAuthStateChange((_event,session)=>setAuthUser(session?.user??null));return ()=>subscription.unsubscribe();},[]);
  useEffect(()=>{setModels([]);fetch("/api/models",{headers:getOpenRouterApiKey()?{Authorization:"Bearer "+getOpenRouterApiKey()}:undefined}).then(r=>r.json()).then(d=>{const available:Model[]=Array.isArray(d.models)?d.models:[];setModels(available);setGatewayReady(Boolean(d.gatewayReady));setModel(current=>available.some(m=>m.id===current)?current:(available.find(m=>m.id==="slot-1-basic")?.id||available.find(m=>m.configured)?.id||""));}).catch(()=>setGatewayReady(false)); try { const raw=JSON.parse(localStorage.getItem("krushy-history")||"[]"); const h:ChatHistoryItem[]=Array.isArray(raw)?raw.map((item:unknown,i:number)=>typeof item==="string"?({id:"legacy-"+i,title:item,messages:[{role:"user",content:item}],updatedAt:0} as ChatHistoryItem):item as ChatHistoryItem).filter((item:ChatHistoryItem)=>item&&typeof item.id==="string"&&Array.isArray(item.messages)):[]; setHistory(h); const used=Number(localStorage.getItem(usageKey)||"0"); setDailyUsage(Number.isFinite(used)?used:0); } catch {} },[]);
  useEffect(()=>{bottom.current?.scrollIntoView({behavior:"smooth"});},[messages,busy]);
  useEffect(()=>{if(!messages.some(m=>m.role==="user"))return;const id=currentChatId||`chat-${Date.now()}`;const first=messages.find(m=>m.role==="user")?.content||"New chat";const item:ChatHistoryItem={id,title:first.trim().slice(0,64)||"New chat",messages,updatedAt:Date.now()};setHistory(previous=>{const next=[item,...previous.filter(chat=>chat.id!==id)].slice(0,30);try{localStorage.setItem("krushy-history",JSON.stringify(next));}catch{}return next;});if(!currentChatId)setCurrentChatId(id);},[messages,currentChatId]);
  async function submitAuth(){
    const supabase=getSupabaseBrowserClient();
    if(!supabase){setAuthMessage("Authentication is not configured yet. Add the Supabase URL and anon key to Vercel environment variables.");return;}
    if(!authEmail.trim()||!authPassword){setAuthMessage("Enter your email and password.");return;}
    if(authMode==="signup"&&authPassword.length<8){setAuthMessage("Use a password with at least 8 characters.");return;}
    setAuthBusy(true);setAuthMessage("");
    try{if(authMode==="signup"){const {data,error}=await supabase.auth.signUp({email:authEmail.trim(),password:authPassword,options:{data:{full_name:authName.trim()},emailRedirectTo:window.location.origin}});if(error)throw error;if(data.session){setAuthUser(data.user);setAccountOpen(false);setAuthPassword("");}else setAuthMessage("Account created. Check your email for the confirmation link, then sign in.");}else{const {data,error}=await supabase.auth.signInWithPassword({email:authEmail.trim(),password:authPassword});if(error)throw error;setAuthUser(data.user);setAccountOpen(false);setAuthPassword("");}}catch(e){setAuthMessage(e instanceof Error?e.message:"Sign-in failed. Please try again.");}finally{setAuthBusy(false);}
  }
  async function signInGoogle(){const supabase=getSupabaseBrowserClient();if(!supabase){setAuthMessage("Add the Supabase URL and anon key to Vercel environment variables first.");return;}setAuthBusy(true);setAuthMessage("");const {error}=await supabase.auth.signInWithOAuth({provider:"google",options:{redirectTo:window.location.origin}});if(error){setAuthMessage(error.message);setAuthBusy(false);}}
  async function signOut(){const supabase=getSupabaseBrowserClient();if(supabase)await supabase.auth.signOut();setAuthUser(null);}
  async function startProCheckout(){
    setProMessage("");
    if(!authUser){setAccountOpen(true);setAuthMessage("Sign in first to request KRUSHY Pro.");return;}
    setCheckoutOpen(true);
  }
  function deleteChat(id:string){
    setHistory(previous=>{const next=previous.filter(chat=>chat.id!==id);try{localStorage.setItem("krushy-history",JSON.stringify(next));}catch{}return next;});
    if(currentChatId===id){setMessages([]);setCurrentChatId("");setError("");}
  }
  function connectComputer(){setError("Computer control is not available in the browser-only KRUSHY AI build. It needs a signed KRUSHY desktop companion for Windows/macOS with explicit permissions. This site cannot silently control your computer.");}
  async function connectWallet(){
    const ethereum=(window as Window & {ethereum?:{request:(args:{method:string})=>Promise<string[]>}}).ethereum;
    if(!ethereum){setError("No compatible browser wallet was found. Install MetaMask or another Ethereum wallet browser extension, then reconnect.");return;}
    setWalletBusy(true);setError("");
    try{const accounts=await ethereum.request({method:"eth_requestAccounts"});if(!accounts?.[0])throw new Error("The wallet did not return an account.");setWalletAddress(accounts[0]);}
    catch(e){setError(e instanceof Error?e.message:"Wallet connection was cancelled.");}
    finally{setWalletBusy(false);}
  }
  useEffect(()=>{
    if(!checkoutOpen) return;
    const isProd=(process.env.NEXT_PUBLIC_MONERIS_ENV||"qa").toLowerCase()==="production";
    const trustedOrigin=isProd?"https://www3.moneris.com":"https://esqa.moneris.com";
    async function handleMonerisMessage(event:MessageEvent){
      if(event.origin!==trustedOrigin||checkoutBusy)return;
      try{
        const data=typeof event.data==="string"?JSON.parse(event.data):event.data;
        const codes=Array.isArray(data?.responseCode)?data.responseCode:[data?.responseCode];
        if(!codes.includes("001")){if(data?.errorMessage)setProMessage(String(data.errorMessage));return;}
        const temporaryToken=typeof data?.dataKey==="string"?data.dataKey:"";
        if(!temporaryToken){setProMessage("Moneris did not return a temporary payment token.");return;}
        setCheckoutBusy(true);
        const supabase=getSupabaseBrowserClient();
        const {data:{session}}=supabase?await supabase.auth.getSession():{data:{session:null}};
        if(!session?.access_token)throw new Error("Your KRUSHY session expired. Sign in again.");
        setProMessage("Moneris token received. Creating your recurring Pro subscription…");
        const res=await fetch("/api/pro/subscribe",{method:"POST",headers:{"Content-Type":"application/json","x-supabase-access-token":session.access_token},body:JSON.stringify({temporaryToken})});
        const result=await res.json().catch(()=>({}));
        if(!res.ok)throw new Error(result.error||"Moneris could not create the subscription.");
        setProActive(Boolean(result.pro));
        setCheckoutOpen(false);
        if(result.pro){
          setProMessage("KRUSHY Pro is active. Your 7 Pro profiles are unlocked.");
        }else{
          await refreshProStatus();
          setProMessage(result.message||"Your subscription is awaiting Moneris confirmation. Pro access will unlock after the verified payment status arrives.");
        }
      }catch(e){setProMessage(e instanceof Error?e.message:"Could not finish Moneris checkout.");}
      finally{setCheckoutBusy(false);}
    }
    window.addEventListener("message",handleMonerisMessage);
    return ()=>window.removeEventListener("message",handleMonerisMessage);
  },[checkoutOpen,checkoutBusy]);
  async function refreshProStatus(){const supabase=getSupabaseBrowserClient();if(!supabase)return;const {data:{session}}=await supabase.auth.getSession();if(!session?.access_token)return;const r=await fetch("/api/pro/status",{headers:{"x-supabase-access-token":session.access_token}});if(r.ok){const d=await r.json();setProActive(Boolean(d.pro));}}
  async function connectOpenRouter(){try{setOpenrouterBusy(true);await initiateOpenRouterOAuth(window.location.origin+window.location.pathname);}catch(e){setOpenrouterBusy(false);setError(e instanceof Error?e.message:"Could not enable AI access.");}}
  function disconnectOpenRouter(){clearOpenRouterApiKey();setOpenrouterConnected(false);}
  async function downloadSelectedModel(){
    if(!model.startsWith("local-")){setError("This KRUSHY mode is managed by the AI engine.");return;}
    setError("");
    try{const {getLocalEngine}=await import("@/lib/local-engine");await getLocalEngine(model,setModelProgress);}
    catch(e){const {resetLocalEngine}=await import("@/lib/local-engine");resetLocalEngine();setError(e instanceof Error?e.message:"Model download failed. Check WebGPU and try again.");}
  }
  async function send(text=input) {
    const value=text.trim(); if((!value&&!attachment)||busy)return;
    const chosen=models.find(m=>m.id===model);
    if(!chosen?.configured){setError("This model is not connected yet.");return;}
    if(model.startsWith("local-")&&attachment){setError("Image understanding is not enabled on the free on-device models yet. No image was attached. Choose a connected cloud vision model when one is configured. Pasting text from the image will work with the local models.");return;}
    const imageForSend=attachment;
    const priorImageBytes=messages.reduce((total,message)=>total+(message.imageSize||0),0);
    if(priorImageBytes+(imageForSend?.size||0)>MAX_UPLOAD_BYTES){setError("Images in this conversation exceed the 3 MB combined limit. Start a new chat before attaching another image.");return;}
    const next=[...messages,{role:"user" as const,content:value,imageUrl:imageForSend?.dataUrl,imageSize:imageForSend?.size}]; setMessages(next);setInput("");setAttachment(null);setError("");setBusy(true);
    try {
      if(model.startsWith("local-")){
        setModelProgress("Checking browser GPU support…");
        const { getLocalEngine, resetLocalEngine } = await import("@/lib/local-engine");
        const engine = await getLocalEngine(model, (progress)=>setModelProgress(progress));
        const persona = model === "local-fast"
          ? "You are KRUSHY FAST, an original everyday assistant inspired by the strengths people value in fast conversational models. Write naturally and warmly. Prioritize concise, useful answers, emails, summaries, brainstorming and everyday questions. Ask only necessary clarifying questions. Do not claim to be Claude or any proprietary model."
          : model === "local-code"
          ? "You are KRUSHY CODE, an original coding, logic and math specialist inspired by the strengths people value in advanced reasoning models. Analyze requirements carefully, give correct runnable code, explain debugging steps, use structured outputs when requested, show calculations, and state assumptions. Do not claim to be GPT or any proprietary model."
          : "You are KRUSHY VISION, an original research and document-analysis specialist inspired by the strengths people value in multimodal research assistants. You can analyze text and document contents pasted into the chat, organize long material, compare sources supplied by the user, extract key points and produce thorough research plans. You cannot see images or read files that have not been pasted as text; say so plainly. Do not claim to be Gemini or any proprietary model.";
        const stream = await engine.chat.completions.create({
          messages:[{role:"system",content:persona},...next.map(m=>({role:m.role,content:m.content}))],
          stream:true,
          temperature:0.7,
          max_tokens:320,
        });
        let answer="";
        setMessages([...next,{role:"assistant",content:"",modelUsed:"SmolLM2-360M-Instruct-q4f16_1 (local)",modelProfile:chosen.name,modelProvider:"MLC WebGPU · On-device"}]);
        for await (const chunk of stream) {
          answer += chunk.choices?.[0]?.delta?.content || "";
          setMessages([...next,{role:"assistant",content:answer,modelUsed:"SmolLM2-360M-Instruct-q4f16_1 (local)",modelProfile:chosen.name,modelProvider:"MLC WebGPU · On-device"}]);
        }
        setModelProgress("");
        if(chosen.plan!=="pro"){const nextUsage=dailyUsage+1;setDailyUsage(nextUsage);localStorage.setItem(usageKey,String(nextUsage));}
        return;
      }
      const apiMessages=next.map(m=>m.imageUrl?{role:m.role,content:[{type:"text",text:m.content},{type:"image_url",image_url:{url:m.imageUrl}}]}:{role:m.role,content:m.content});
      const openrouterKey=getOpenRouterApiKey();const supabase=getSupabaseBrowserClient();const {data:{session}}=supabase?await supabase.auth.getSession():{data:{session:null}};const res=await fetch("/api/chat",{method:"POST",headers:{...(openrouterKey?{Authorization:"Bearer "+openrouterKey}:{}),...(session?.access_token?{"x-supabase-access-token":session.access_token}:{}),"Content-Type":"application/json"},body:JSON.stringify({model,mode,messages:apiMessages})});
      if(!res.ok){const d=await res.json().catch(()=>({}));throw new Error(d.error||"Request failed");}
      if(!res.body)throw new Error("Streaming is not supported by this response.");
      const reader=res.body.getReader();const decoder=new TextDecoder();let answer="";let buffer="";
      const modelUsed=res.headers.get("X-Krushy-Model-Used")||chosen.name;const modelProvider=chosen.maker||"Connected provider";const fallbackAttempted=res.headers.get("X-Krushy-Fallback-Attempted")==="true";
      setMessages([...next,{role:"assistant",content:"",modelUsed,modelProfile:chosen.name,modelProvider,fallbackAttempted}]);
      const consumeLine=(line:string)=>{if(!line.startsWith("data:"))return;const raw=line.slice(5).trim();if(!raw||raw==="[DONE]")return;const json=JSON.parse(raw);if(json.error)throw new Error(typeof json.error==="string"?json.error:json.error.message||"The model provider returned an error.");const delta=json.choices?.[0]?.delta?.content;if(typeof delta==="string"&&delta){answer+=delta;setMessages([...next,{role:"assistant",content:answer,modelUsed,modelProfile:chosen.name,modelProvider,fallbackAttempted}]);}};
      while(true){const {value,done}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});const chunks=buffer.split(/\r?\n/);buffer=chunks.pop()||"";for(const line of chunks){if(line.startsWith("data:"))consumeLine(line);}}
      buffer+=decoder.decode();if(buffer.trim())consumeLine(buffer.trim());if(!answer.trim())throw new Error("The model connection ended without an answer. Try another KRUSHY mode or try again in a moment.");if(chosen.plan!=="pro"){const nextUsage=dailyUsage+1;setDailyUsage(nextUsage);localStorage.setItem(usageKey,String(nextUsage));}
    }catch(e){const message=e instanceof Error?e.message:"Something went wrong.";
      if(model.startsWith("local-")&&(/disposed|mapAsync|GPUBuffer|external Instance|device lost|device was lost/i.test(message))){const {resetLocalEngine}=await import("@/lib/local-engine");resetLocalEngine();setError("Your phone/browser lost its WebGPU session. KRUSHY cleared the failed model safely. Reload this page, close other tabs, then try Download / load selected model again. KRUSHY now uses a much smaller 360M model to reduce GPU memory use. If it happens again, WebGPU is unstable on this browser/device and local AI cannot run reliably here.");}
      else setError(message);
      setMessages(next);}finally{setModelProgress("");setBusy(false);}
  }
  function voiceInput(){
    const w=window as Window & {webkitSpeechRecognition?:new()=>any;SpeechRecognition?:new()=>any};
    const C=w.SpeechRecognition||w.webkitSpeechRecognition;
    if(!C){setError("Voice input is not supported in this browser. Try Chrome.");return;}
    const recognition=new C();recognition.lang="en-CA";recognition.interimResults=true;recognition.onstart=()=>setListening(true);recognition.onend=()=>setListening(false);recognition.onerror=()=>{setListening(false);setError("Microphone unavailable. Check browser permissions.");};recognition.onresult=(e:any)=>{let t="";for(let i=e.resultIndex;i<e.results.length;i++)t+=e.results[i][0].transcript;setInput(t);};recognition.start();
  }
  function speak(text:string){if(!("speechSynthesis" in window)){setError("Speech playback is unavailable.");return;}window.speechSynthesis.cancel();const u=new SpeechSynthesisUtterance(text);u.onstart=()=>setSpeaking(true);u.onend=()=>setSpeaking(false);u.onerror=()=>setSpeaking(false);window.speechSynthesis.speak(u);}
  async function pickImage(event:React.ChangeEvent<HTMLInputElement>){const file=event.target.files?.[0];event.target.value="";if(!file)return;const vision=models.find(m=>m.id==="slot-9-vision"&&m.configured);if(mode==="code")setMode("chat");if(model!=="slot-9-vision"){if(vision){setModel(vision.id);setError(`Switched to ${vision.name} for image understanding.`);}else{setError("Image understanding is not available in the current setup. Choose another task or try again later.");return;}}else if(!selected?.configured){setError("Image understanding is not ready yet. Please try again later.");return;}setCompressing(true);setError("");try{setAttachment(await prepareImage(file));}catch(e){setError(e instanceof Error?e.message:"Image processing failed.");}finally{setCompressing(false);}}
  function fresh(){setMessages([]);setCurrentChatId("");setError("");setInput("");setAttachment(null);setSidebar(false);setProTool("none");}
  function openHistoryChat(chat:ChatHistoryItem){setMessages(chat.messages);setCurrentChatId(chat.id);setInput("");setAttachment(null);setError("");setSidebar(false);}
  function previewProTool(tool: "search"|"research"|"image"|"files"|"voice"|"projects", label: string){setProTool(tool);setError(`${label} is visible in Pro Preview. It will activate when the required KRUSHY services are ready. Your message has not been sent to an external service.`);}
  return <main className="shell">
    <aside className={`sidebar ${sidebar?"open":""}`}>
      <div className="brand"><div className="brand-mark"><svg viewBox="0 0 64 64" aria-hidden="true"><path d="M8 43 15 15l17 15L49 15l7 28-24 10L8 43Z" fill="none" stroke="currentColor" strokeWidth="4" strokeLinejoin="round"/><path d="M18 45h28M24 54h16" stroke="currentColor" strokeWidth="4" strokeLinecap="round"/><path d="m15 15 3-7 5 6M49 15l3-7 4 7" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"/></svg></div><div><b>KRUSHY<span> AI</span></b><small>YOUR AI WORKSPACE</small></div><button className="mobile-close" onClick={()=>setSidebar(false)}>×</button></div>
      <button className="new-chat" onClick={fresh}><span>＋</span> New chat</button>
      <div className="side-label">WORKSPACE</div>
      <button className={mode==="chat"?"nav active":"nav"} onClick={()=>changeMode("chat")}><span>◉</span> AI Chat</button>
      <button className={mode==="code"?"nav active":"nav"} onClick={()=>changeMode("code")}><span>⌘</span> KRUSHY CODE <em>FREE</em></button>
      <button className="nav" onClick={()=>setError("Voice mode: use the microphone beside the message box to talk, then tap the speaker on an answer.")}><span>◖</span> Voice chat</button>
      <div className="side-label history-label">RECENT CHATS</div>
      <div className="history">{history.length?history.map(chat=><div className={currentChatId===chat.id?"history-row current":"history-row"} key={chat.id}><button className="history-open" onClick={()=>openHistoryChat(chat)} title={chat.title}><span className="history-glyph">◷</span><span>{chat.title}</span></button><button className="history-delete" onClick={()=>deleteChat(chat.id)} aria-label={"Delete "+chat.title} title="Delete chat">×</button></div>):<div className="history-empty">Your conversations will appear here.</div>}</div>
      <div className="side-bottom"><div className="profile"><div className="avatar">K</div><div><b>KRUSHY</b><small>Personal workspace</small></div></div><div className="powered">KRUSHY MODEL FAMILY</div><button className="wallet-connect" onClick={walletAddress?()=>setWalletAddress(""):connectWallet} disabled={walletBusy}>{walletBusy?"CONNECTING WALLET…":walletAddress?"WALLET · "+walletAddress.slice(0,6)+"…"+walletAddress.slice(-4)+" · DISCONNECT":"CONNECT WALLET"}</button><button className="wallet-connect" onClick={connectComputer}>CONNECT COMPUTER</button><small className="desktop-note">Desktop control requires the signed KRUSHY companion app.</small></div>
    </aside>
    <section className="main">
      <header className="topbar"><button className="menu-btn" onClick={()=>setSidebar(!sidebar)} aria-label="Open menu">☰</button><div className="mobile-brand"><svg viewBox="0 0 64 64" aria-hidden="true"><path d="M8 43 15 15l17 15L49 15l7 28-24 10L8 43Z" fill="none" stroke="currentColor" strokeWidth="4" strokeLinejoin="round"/><path d="M18 45h28M24 54h16" stroke="currentColor" strokeWidth="4" strokeLinecap="round"/></svg><b>KRUSHY <i>AI</i></b></div><div className="crumb">Workspace <span>/</span> <b>{mode==="code"?"KRUSHY CODE":"AI Chat"}</b></div><div className="top-right"><button className="pro-top-button" onClick={()=>{setProExpanded(true);startProCheckout();}}>✦ PRO</button>{!gatewayReady&&<button className="account-btn" onClick={openrouterConnected?disconnectOpenRouter:connectOpenRouter} disabled={openrouterBusy}>{openrouterBusy?"Connecting…":openrouterConnected?"AI access ✓":"Enable AI access"}</button>}{authUser?<button className="account-btn" onClick={signOut}>{authUser.email?.split("@")[0]||"Account"} · Sign out</button>:<button className="account-btn" onClick={()=>{setAuthMessage("");setAccountOpen(true)}}>Sign in</button>}<span className="status-text">{gatewayReady?"AI ENGINE READY":openrouterConnected?"AI ACCESS CONNECTED":"AI ENGINE SETUP REQUIRED"}</span><button className="icon-btn" onClick={fresh} title="New chat">＋</button></div></header>
      <div className="content">
        <div className="hero-kicker"><span/> KRUSHYAI · YOUR AI WORKSPACE <span className="line"/></div>
        {modelProgress&&<div className="model-loading"><div className="download-heading"><span className="download-spin"/> WORKSPACE SETUP</div><b>{modelProgress}</b><div className="download-track"><i/></div><small>First download can take a few minutes. Keep this tab open; the model is cached on this device.</small></div>}
        <div className="mobile-model-picker"><div className="mobile-picker-heading"><b>CHOOSE YOUR KRUSHY MODE</b><span>{activeModels.length} PROFILES</span></div><div className="mobile-model-grid">{activeModels.map(m=><button type="button" key={m.id} className={model===m.id?"mobile-model-card selected":"mobile-model-card"} onClick={()=>setModel(m.id)}><span className="mobile-card-top"><b>{m.name}</b><i className={m.plan==="pro"?"pro":"free"}>{m.plan==="pro"?"PRO":"FREE TIER"}</i></span><small>{m.task}</small><span className="mobile-card-bottom"><em className={m.id.startsWith("local-")?"zero":"variable"}>{m.id.startsWith("local-")?"$0 ON DEVICE":m.plan==="pro"?"PREMIUM ACCESS":"INCLUDED ACCESS"}</em><em>{m.configured?"ROUTE SET":"NOT CONNECTED"}</em></span></button>)}</div></div><div className="mobile-provider"><span>ACTIVE MODE</span><b>{selected?.name||"Select a mode"}</b><small>{selected?.configured?"Ready for your next prompt":"This mode is being prepared"}</small></div>
        {messages.length===0?<div className="welcome"><div className="orb"><svg className="hero-crown" viewBox="0 0 120 100" aria-label="KRUSHY crown"><path d="M12 28 34 49 59 10 84 49 108 27 98 77H22L12 28Z" fill="none" stroke="currentColor" strokeWidth="7" strokeLinejoin="round"/><path d="M27 88h66" stroke="currentColor" strokeWidth="7" strokeLinecap="round"/><circle cx="12" cy="24" r="5" fill="currentColor"/><circle cx="59" cy="8" r="5" fill="currentColor"/><circle cx="108" cy="23" r="5" fill="currentColor"/></svg></div><h1>{mode==="code"?"LET'S BUILD.":"WHAT'S ON YOUR MIND?"}</h1><p>{mode==="code"?"Your AI coding partner. Plan, write, debug and understand code.":"Ten specialist profiles built around speed, reasoning, coding and creative work. Choose your KRUSHY mode and get straight to work."}</p>
          <div className="model-strip"><span className="model-pulse"/> ACTIVE MODE <b>{selected?.name||"KRUSHY MAX"}</b><span className="model-maker">{selected?.task||"Your AI workspace"}</span></div>
        </div>:<div className="conversation">{messages.map((m,i)=><article className={`message ${m.role}`} key={i}><div className="message-avatar">{m.role==="user"?"YOU":"K"}</div><div className="message-body"><div className="message-head">{m.role==="user"?"YOU":"KRUSHYAI"}{m.role==="assistant"&&<button className="speak" onClick={()=>speak(m.content)}>▶ Listen</button>}</div><div className="message-text">{renderMessageContent(m.content||" ")}</div>{m.imageUrl&&<img className="message-image" src={m.imageUrl} alt="User attachment"/>}{m.role==="assistant"&&m.modelUsed&&<div className="model-confirmation"><div className="model-confirmation-title">✓ KRUSHY RESPONSE</div><b>Mode:</b> {m.modelProfile||"KRUSHY AI"}<p>Your selected KRUSHY mode is active for this response.</p></div>}</div></article>)}{busy&&messages.at(-1)?.role==="user"&&<div className="thinking"><span/> KRUSHYAI IS THINKING</div>}<div ref={bottom}/></div>}
        {error&&<div className="error"><b>!</b> {error}<button onClick={()=>setError("")}>×</button></div>}
        <div className="composer-wrap"><div className="composer">{attachment&&<div className="attachment-preview"><img src={attachment.dataUrl} alt="Selected upload"/><span>{attachment.name} · {(attachment.size/1024).toFixed(0)} KB</span><button type="button" onClick={()=>setAttachment(null)} aria-label="Remove image">×</button></div>}<textarea value={input} onChange={e=>setInput(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();send()}}} placeholder={mode==="code"?"Ask KRUSHYAI to write, debug or explain code...":"Message KRUSHYAI..."} rows={2}/><div className="composer-bottom"><div className="composer-tools"><input ref={fileInput} className="file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={pickImage}/><button className="tool" type="button" onClick={()=>fileInput.current?.click()} disabled={compressing||busy} title="Attach image">▧ <span>{compressing?"Preparing":"Image"}</span></button><button className={mode==="code"?"tool selected":"tool"} onClick={()=>changeMode(mode==="code"?"chat":"code")}>⌘ <span>Code</span></button><button className={listening?"tool selected":"tool"} onClick={voiceInput}>{listening?"●":"◖"} <span>{listening?"Listening":"Voice"}</span></button><span className="hint">Enter to send · Shift + Enter for new line</span></div><button className="send" onClick={()=>send()} disabled={busy||(!input.trim()&&!attachment)}>{busy?"…":"↑"}</button></div></div><div className="composer-note">{(model==="slot-9-vision")&&selected?.configured?"Images supported · PNG, JPEG, WebP, GIF · compressed to max 3 MB":"Image analysis requires a connected vision model"} · KRUSHYAI can make mistakes.</div></div>
      </div>
    </section>
    <aside className="model-panel"><div className="panel-title">KRUSHY MODES <span>● {gatewayReady?"ROUTE CONFIGURED":"SETUP REQUIRED"}</span></div><div className="plan-usage"><b>DEVICE COUNTER</b> {Math.max(0,dailyLimit-dailyUsage)} / 20 local estimate · server quota applies to signed-in accounts</div>{proExpanded && (<section className="pro-preview-card"><div className="pro-preview-heading"><span>✦ KRUSHY PRO</span><em>PREVIEW</em></div><h3>More ways to work</h3><p>Explore premium workspace tools while provider setup is pending.</p><div className="pro-feature-grid">{(["search","research","image","files","voice","projects"] as const).map((tool)=> <button key={tool} onClick={()=>previewProTool(tool,tool==="search"?"Web Search":tool==="research"?"Deep Research":tool==="image"?"Image generation":tool==="files"?"File analysis":tool==="voice"?"Advanced voice":"Projects")}><span>{tool==="search"?"⌕":tool==="research"?"◉":tool==="image"?"✧":tool==="files"?"▤":tool==="voice"?"◖":"▦"}</span><b>{tool==="search"?"Web search":tool==="research"?"Deep research":tool==="image"?"Image studio":tool==="files"?"File analysis":tool==="voice"?"Advanced voice":"Projects"}</b><small>{tool==="search"?"Find current information":tool==="research"?"Multi-step research":tool==="image"?"Create visual concepts":tool==="files"?"Analyze documents":tool==="voice"?"Voice sessions":"Organize work"}</small></button>)}</div><div className="pro-preview-note">{proActive?"PRO ACTIVE · 7 PREMIUM PROFILES UNLOCKED":"PRO SUBSCRIPTION · MONTHLY ACCESS TO 7 PREMIUM PROFILES"}</div><button className="account-primary" disabled={proBusy||proActive} onClick={startProCheckout}>{proActive?"PRO ACTIVE":"View gift-card upgrade"}</button>{proMessage&&<div className="auth-message">{proMessage}</div>}</section>)}<div className="download-model">KRUSHY ENGINE · {gatewayReady?"READY":"CHECKING CONNECTION"}</div><p>Choose a mode based on the work you want to do. KRUSHY automatically routes requests through its configured AI engine.</p><div className="provider-model-picker"><label htmlFor="krushy-model-select">CHOOSE YOUR MODE</label><select id="krushy-model-select" value={model} onChange={e=>setModel(e.target.value)}>{activeModels.map(m=><option key={m.id} value={m.id}>{m.name}{m.configured?"":" · NOT CONNECTED"}</option>)}</select><div className="provider-readout"><span>SELECTED MODE</span><b>{selected?.name||"No mode selected"}</b><small>{selected?.configured?"Ready to use":"Setup required before use"}</small></div></div><div className="model-list">{activeModels.map(m=><button key={m.id} className={model===m.id?"model-option chosen":"model-option"} onClick={()=>setModel(m.id)}><div className="model-icon">{m.id==="slot-10-max"?"✦":m.id==="slot-4-opus"?"✦":m.id==="slot-5-fable"?"✧":m.id==="slot-6-astra"?"◈":m.id==="slot-7-code"?"⌘":m.id==="slot-8-agent"?"◇":m.id==="slot-9-vision"?"◉":"✳"}</div><div className="model-info"><div className="model-name-line"><b>{m.name}</b><span className={m.plan==="pro"?"tier-pill pro":"tier-pill free"}>{m.plan==="pro"?"PRO ACCESS":"FREE ACCESS"}</span></div><small>{m.task}</small><div className="model-cost-line"><span className={m.id.startsWith("local-")?"cost-pill zero":"cost-pill variable"}>{m.id.startsWith("local-")?"$0 · ON DEVICE":m.plan==="pro"?"PREMIUM ACCESS":"INCLUDED ACCESS"}</span><span className={m.configured?"connection-state ready":"connection-state"}>{m.configured?"ROUTE SET":"NOT CONNECTED"}</span></div></div><span className="radio">{model===m.id?"●":"○"}</span></button>)}</div><div className="panel-footer"><div className="secure">♢ <span><b>PRIVATE CONNECTION</b><small>Local models run on your device</small></span></div><a href="https://github.com/Tissu36/KrushyAi" target="_blank" rel="noreferrer">KRUSHY support ↗</a></div></aside>
    {checkoutOpen&&<div className="account-backdrop" onClick={()=>setCheckoutOpen(false)}><section className="account-modal gift-card-modal" onClick={e=>e.stopPropagation()}><button className="account-close" onClick={()=>setCheckoutOpen(false)}>×</button><div className="account-logo">✦</div><h2>KRUSHY PRO · GIFT CARD PAYMENTS</h2><p>Credit and debit cards are not offered in this checkout. Gift-card payments require manual verification before Pro can be activated.</p><div className="gift-card-options"><label>Gift card brand<select value={giftCardBrand} onChange={e=>setGiftCardBrand(e.target.value as typeof giftCardBrand)}><option>PlayStation</option><option>Amazon</option><option>Xbox</option></select></label><label>Card currency<select value={giftCardCurrency} onChange={e=>setGiftCardCurrency(e.target.value as typeof giftCardCurrency)}><option value="CAD">CAD · Canadian dollars</option><option value="USD">USD · US dollars</option></select></label></div><div className="gift-card-notice"><b>Accepted brands</b><span>PlayStation · Amazon · Xbox</span><small>Only cards matching the selected currency and region can be reviewed. A US card is not interchangeable with a Canadian card.</small></div><div className="auth-message">Secure gift-card submission and admin verification are not configured yet. Do not enter or send a gift-card code until this is enabled. No payment has been taken and Pro has not been activated.</div><button className="account-primary" onClick={()=>setCheckoutOpen(false)}>Close</button></section></div>}    {accountOpen&&<div className="account-backdrop" onClick={()=>setAccountOpen(false)}><section className="account-modal" onClick={e=>e.stopPropagation()}><button className="account-close" onClick={()=>setAccountOpen(false)}>×</button><div className="account-logo"><svg viewBox="0 0 64 64" aria-hidden="true"><path d="M8 43 15 15l17 15L49 15l7 28-24 10L8 43Z" fill="none" stroke="currentColor" strokeWidth="4" strokeLinejoin="round"/><path d="M18 45h28M24 54h16" stroke="currentColor" strokeWidth="4" strokeLinecap="round"/></svg></div><h2>{authMode==="signin"?"Welcome back":"Create your KRUSHY account"}</h2><p>{authMode==="signin"?"Sign in to your personal AI workspace.":"Create an account to keep your workspace connected."}</p><button className="google-auth" onClick={signInGoogle} disabled={authBusy}><b>G</b> Continue with Google</button><div className="auth-divider"><span/>OR CONTINUE WITH EMAIL<span/></div>{authMode==="signup"&&<input className="auth-input" value={authName} onChange={e=>setAuthName(e.target.value)} placeholder="Your name" autoComplete="name"/>}<input className="auth-input" type="email" value={authEmail} onChange={e=>setAuthEmail(e.target.value)} placeholder="Email address" autoComplete="email"/><input className="auth-input" type="password" value={authPassword} onChange={e=>setAuthPassword(e.target.value)} placeholder="Password (at least 8 characters)" autoComplete={authMode==="signin"?"current-password":"new-password"}/>{authMessage&&<div className="auth-message">{authMessage}</div>}<button className="account-primary" onClick={submitAuth} disabled={authBusy}>{authBusy?"Please wait…":authMode==="signin"?"Sign in":"Create account"}</button><div className="auth-switch">{authMode==="signin"?"New to KRUSHYAI?":"Already have an account?"} <button onClick={()=>{setAuthMode(authMode==="signin"?"signup":"signin");setAuthMessage("");}}>{authMode==="signin"?"Create account":"Sign in"}</button></div><button className="guest-link" onClick={()=>setAccountOpen(false)}>Continue as guest</button></section></div>}{sidebar&&<button className="scrim" onClick={()=>setSidebar(false)}/>}
  </main>;
}
