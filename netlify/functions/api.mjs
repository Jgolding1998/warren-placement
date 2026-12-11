import {randomUUID} from "node:crypto";
import {serialized,currentBase,store} from "../../src/state.mjs";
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
export default async function handler(req,context) {
  const {pathname}=new URL(req.url), method=req.method;
  const traces=[];
  function observe(r) {
    const headers=Object.fromEntries(Object.entries(r.headers).filter(([k])=>k.startsWith("x-")&&!/token|auth|secret|cookie|forwarded|key/i.test(k)||k==="retry-after"));
    const interesting=r.status!==200 || Object.keys(headers).some(k=>k.includes("warren")) || r.path==="/hosts";
    if(interesting && traces.length<30) traces.push({method:r.method,path:r.path,status:r.status,data:r.data,headers});
  }
  try {
    if(pathname==="/reset" && method==="POST") {
      const base=validBase((await body(req))?.hypervisor);
      if(!base) return fail(400,"invalid hypervisor");
      return await serialized(async state=>{state.base=base;return reply(204);});
    }
    if(pathname==="/vms" && method==="POST") {
      const input=await body(req);
      if(!validName(input?.id)||!validName(input?.group)) return fail(400,"id and group required");
      return await serialized(state=>state.base?createVM(state.base,input.id,input.group,observe):fail(503,"reset required"));
    }
    if(pathname.startsWith("/vms/")) {
      let id;
      try {id=decodeURIComponent(pathname.slice(5));} catch {return fail(400,"invalid id");}
      if(!validName(id)) return fail(400,"invalid id");
      if(method==="GET") {
        const base=await currentBase();
        return base?await getVM(base,id,observe):fail(503,"reset required");
      }
      if(method==="DELETE") return await serialized(s=>s.base?deleteVM(s.base,id,observe):fail(503,"reset required"));
    }
    return fail(405,"method not allowed");
  } catch(e) {
    console.error("placement request failed", e.name, String(e.message).replace(/https?:\/\/\S+/g,"[upstream]").slice(0,140));
    return fail(503,"service temporarily unavailable");
  } finally {
    if(traces.length) context.waitUntil(store().setJSON("events/"+Date.now()+"-"+randomUUID(),traces).catch(()=>{}));
  }
}

