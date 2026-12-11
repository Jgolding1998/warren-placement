const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export const reply = (status, body) => body === undefined
  ? new Response(null, {status, headers: {"Cache-Control": "no-store"}})
  : Response.json(body, {status, headers: {"Cache-Control": "no-store"}});
export const fail = (status, error) => reply(status, {error});
export function validBase(input) {
  if (typeof input !== "string" || input.length > 2048) return null;
  try {
    const u = new URL(input);
    if (u.origin !== "https://challenge.warren.io" || u.username || u.password || u.search || u.hash) return null;
    return u.href.replace(/\/+$/, "");
  } catch { return null; }
}
export function validName(s) {
  return typeof s === "string" && s.trim().length > 0 && s.length <= 256 &&
    !/[\u0000-\u001f\u007f/\\]/.test(s) && s !== "." && s !== "..";
}
async function call(base, path, method, body, observe) {
  let result;
  try {
    const response = await fetch(base + path, {
      method, redirect:"error", signal:AbortSignal.timeout(2200),
      headers: body ? {"Content-Type":"application/json"} : {},
      body: body ? JSON.stringify(body) : undefined
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = null; }
    result = { status:response.status, data, headers:Object.fromEntries(response.headers), raw:raw.slice(0,2048) };
  } catch {
    result = {status:0, data:null, headers:{}, raw:"transport error or timeout"};
  }
  if (observe) observe({method, path, ...result});
  return result;
}
async function list(base, key, observe) {
  for(let attempt=0; attempt<3; attempt++) {
    const res = await call(base, "/"+key, "GET", null, observe);
    if(res.status === 200 && Array.isArray(res.data?.[key])) return res.data[key];
    if(res.status && res.status < 500 && res.status !== 429) break;
    await pause(40*(attempt+1));
  }
  throw new Error("inventory unavailable");
}
function record(vm) { return {id:vm.id, group:vm.group, host:vm.host}; }
export async function getVM(base,id,observe) {
  const vm = (await list(base,"vms",observe)).find(v=>v.id===id);
  return vm ? reply(200,record(vm)) : fail(404,"unknown VM");
}
export async function createVM(base,id,group,observe) {
  if(!validName(id)||!validName(group)) return fail(400,"invalid id or group");
  const excluded = new Set();
  let uncertain = false;
  for(let attempt=0;attempt<6;attempt++) {
    const [hosts,vms] = await Promise.all([list(base,"hosts",observe),list(base,"vms",observe)]);
    const existing = vms.find(v=>v.id===id);
    if(existing) return uncertain && existing.group===group ? reply(201,record(existing)) : fail(409,"VM already exists");
    const occupied = new Set(vms.filter(v=>v.group===group).map(v=>v.host));
    const candidates = hosts.filter(h=>validName(h.name) && !occupied.has(h.name) && !excluded.has(h.name));
    candidates.sort((a,b)=>a.vm_count-b.vm_count || (a.name<b.name?-1:a.name>b.name?1:0));
    if(!candidates.length) return fail(409,"no eligible host");
    const host = candidates[0].name;
    const res = await call(base,"/hosts/"+encodeURIComponent(host)+"/vms","POST",{id,group},observe);
    if(res.status === 201) return reply(201,{id,group,host});
    if(res.status===409 && !uncertain && res.data?.host) return fail(409,"VM conflict");
    if(res.status===429) {
      const seconds = Number(res.headers["retry-after"]);
      await pause(Number.isFinite(seconds) && seconds>0 ? Math.min(1500,seconds*1000):100);
      continue;
    }
    uncertain = true;
    if(res.status===503 || res.status===404 || res.status===423) excluded.add(host);
    else if(res.status && res.status<500 && res.status!==409) return fail(502,"hypervisor rejected placement");
    await pause(40);
  }
  const found = (await list(base,"vms",observe)).find(v=>v.id===id && v.group===group);
  return found && uncertain ? reply(201,record(found)) : fail(503,"placement unavailable");
}
export async function deleteVM(base,id,observe) {
  let ambiguous = false;
  for(let i=0;i<3;i++) {
    const res=await call(base,"/vms/"+encodeURIComponent(id),"DELETE",null,observe);
    if(res.status===204 || (ambiguous && res.status===404)) return reply(204);
    if(res.status===404) return fail(404,"unknown VM");
    if(res.status && res.status<500 && res.status!==429) break;
    ambiguous = res.status!==429;
    await pause(60*(i+1));
  }
  return fail(503,"deletion unavailable");
}

