import {getStore} from "@netlify/blobs";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
export const store = () => getStore({name:"warren-control",consistency:"strong"});
const key = "control";
export async function currentState() {
  return await store().get(key,{type:"json"});
}
export async function serialized(fn) {
  const db=store(), owner=randomUUID(), deadline=Date.now()+18000;
  while(Date.now()<deadline) {
    const before=await db.getWithMetadata(key,{type:"json"});
    if(!before?.data?.owner || before.data.until<Date.now()) {
      const state={base:before?.data?.base??null,journal:(before?.data?.journal??[]).filter(e=>e.at>Date.now()-60000),owner,until:Date.now()+60000};
      const guard=before ? {onlyIfMatch:before.etag} : {onlyIfNew:true};
      const lock=await db.setJSON(key,state,guard);
      if(lock.modified) {
        try { return await fn(state); }
        finally {
          const release=await db.setJSON(key,{base:state.base,journal:state.journal,owner:null,until:0},{onlyIfMatch:lock.etag});
          if(!release.modified) throw new Error("lease lost");
        }
      }
    }
    await delay(45+Math.random()*70);
  }
  throw new Error("cluster busy");
}

