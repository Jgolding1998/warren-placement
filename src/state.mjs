import { getStore } from "@netlify/blobs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const store = () => getStore({ name: "warren-control", consistency: "strong" });
const key = "control";
const LEASE_MS = 18000; // Covers the 8.5-second upstream budget and a persistence margin.
export async function currentState() {
  return await store().get(key, { type: "json" });
}

// An ETag protects both acquisition and release. A late worker cannot overwrite a newer reset.
export async function serialized(fn, db = store()) {
  const owner = randomUUID();
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const before = await db.getWithMetadata(key, { type: "json" });
    if (!before?.data?.owner || before.data.until < Date.now()) {
      const prior = Array.isArray(before?.data?.journal) ? before.data.journal : [];
      const state = {
        base: before?.data?.base ?? null,
        journal: prior.filter(event => event.at > Date.now() - 60000),
        owner, until: Date.now() + LEASE_MS
      };
      const guard = before ? { onlyIfMatch: before.etag } : { onlyIfNew: true };
      const lock = await db.setJSON(key, state, guard);
      if (lock.modified) {
        try { return await fn(state); }
        finally {
          const next = { base: state.base, journal: state.journal, owner: null, until: 0 };
          const released = await db.setJSON(key, next, { onlyIfMatch: lock.etag });
          if (!released.modified) throw new Error("cluster ownership changed");
        }
      }
    }
    await delay(45 + Math.random() * 70);
  }
  throw new Error("cluster busy");
}
