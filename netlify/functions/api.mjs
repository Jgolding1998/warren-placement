import {randomUUID} from "node:crypto";
import {serialized,currentState,store} from "../../src/state.mjs";
import {validName,validBase,createVM,deleteVM,getVM,fail,reply} from "../../src/placement.mjs";
export const config={path:["/reset","/vms","/vms/:id"]};
async function body(req) {
  if(Number(req.headers.get("content-length"))>8192) return null;
  const reader=req.body?.getReader();
  if(!reader) return null;
  let bytes=0, parts=[];
  try {
    for(;;) {
      const {value,done}=await reader.read();
      if(done) break;
      bytes+=value.length;
      if(bytes>8192){await reader.cancel();return null;}
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {return null;}
}
async function handle(req,traces) {
  const {pathname}=new URL(req.url), method=req.method;
  function observe(r) {
    const headers=Object.fromEntries(Object.entries(r.headers).filter(([k])=>k.startsWith("x-")&&!/token|auth|secret|cookie|forwarded|key/i.test(k)||k==="retry-after"));
    if(traces.length<32) traces.push({at:Date.now(),method:r.method,path:r.path,status:r.status,data:r.data,headers});
  }
  try {
    if(pathname==="/reset" && method==="POST") {
      const input=await body(req);
      const base=validBase(input?.hypervisor);
      const extras=Object.keys(input??{}).filter(k=>k!=="hypervisor");
      traces.push({event:"reset",valid:Boolean(base),fields:extras});
      if(!base) return fail(400,"invalid hypervisor");
      return await serialized(async state=>{state.base=base;state.journal=[];return reply(204);});
    }
    if(pathname==="/vms" && method==="POST") {
      const input=await body(req);
      traces.push({event:"create",fields:Object.keys(input??{}),valid:Boolean(validName(input?.id)&&validName(input?.group))});
      if(!validName(input?.id)||!validName(input?.group)) return fail(400,"id and group required");
      return await serialized(async state=>{
        if(!state.base) return fail(503,"reset required");
        const result=await createVM(state.base,input.id,input.group,observe,state.journal);
        if(result.status===201) state.journal.push({...await result.clone().json(),at:Date.now()});
        return result;
      });
    }
    if(pathname.startsWith("/vms/")) {
      let id;
      try {id=decodeURIComponent(pathname.slice(5));} catch {return fail(400,"invalid id");}
      if(!validName(id)) return fail(400,"invalid id");
      if(method==="GET") {
        const state=await currentState();
        return state?.base?await getVM(state.base,id,observe,state.journal):fail(503,"reset required");
      }
      if(method==="DELETE") return await serialized(async state=>{
        if(!state.base) return fail(503,"reset required");
        const result=await deleteVM(state.base,id,observe);
        if(result.status===204) state.journal.push({id,deleted:true,at:Date.now()});
        return result;
      });
    }
    return fail(405,"method not allowed");
  } catch(e) {
    console.error("placement request failed", e.name, String(e.message).replace(/https?:\/\/\S+/g,"[upstream]").slice(0,140));
    return fail(503,"service temporarily unavailable");
  }
}
export default async function handler(req,context) {
  const start=Date.now(), traces=[];
  const result=await handle(req,traces);
  const pathname=new URL(req.url).pathname;
  traces.push({event:"response",method:req.method,path:pathname,status:result.status,elapsed:Date.now()-start});
  const namespace="trace-v3/";
  context.waitUntil(store().setJSON(namespace+start+"-"+randomUUID(),traces).catch(()=>{}));
  return result;
}

