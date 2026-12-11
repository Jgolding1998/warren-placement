import { setTimeout as sleep } from "node:timers/promises";

const OPERATION_MS = 8500;
const timeout = () => Date.now() + OPERATION_MS;
const compareNames = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const reply = (status, body) => {
  const options = { status, headers: { "Cache-Control": "no-store" } };
  return body === undefined ? new Response(null, options) : Response.json(body, options);
};
export const fail = (status, error) => reply(status, { error });

export function validBase(input) {
  if (typeof input !== "string" || input.length > 2048) return null;
  try {
    const url = new URL(input);
    if (url.origin !== "https://challenge.warren.io" || url.username || url.password || url.search || url.hash) return null;
    return url.href.replace(/\/+$/, "");
  } catch { return null; }
}

export function validName(s) {
  return typeof s === "string" && s.isWellFormed() && s.trim().length > 0 && s.length <= 256 &&
    !/[\u0000-\u001f\u007f/\\]/.test(s) && s !== "." && s !== "..";
}

function timestamp(value) {
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  return Date.parse(value);
}

function retryDelay(headers, fallback) {
  const value = headers["retry-after"];
  if (!value) return fallback;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : fallback;
}

// All outbound requests share the operation budget and stay on the configured origin.
async function call(base, path, method, body, observe, deadline) {
  if (!validBase(base)) throw new Error("invalid upstream");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("operation deadline exceeded");
  let result;
  try {
    const response = await fetch(base + path, {
      method, redirect: "error", signal: AbortSignal.timeout(Math.min(2000, remaining)),
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => null);
    result = { status: response.status, data, headers: Object.fromEntries(response.headers) };
  } catch {
    result = { status: 0, data: null, headers: {} };
  }
  observe?.({ method, path, ...result });
  return result;
}

const transient = status => !status || status >= 500 || status === 429;
async function inventory(base, key, observe, deadline) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await call(base, "/" + key, "GET", null, observe, deadline);
    if (res.status === 200 && Array.isArray(res.data?.[key])) {
      return { items: res.data[key], asOf: timestamp(res.data.as_of ?? res.headers["x-as-of"]) };
    }
    const delay = retryDelay(res.headers, 40 * (attempt + 1));
    if (!transient(res.status) || delay > 1000 || Date.now() + delay >= deadline) break;
    await sleep(delay);
  }
  throw new Error("inventory unavailable");
}

function reconcile(snapshot, journal) {
  const byId = new Map(snapshot.items.map(vm => [vm.id, vm]));
  // Account for small clock differences between the writer and the inventory server.
  const cutoff = Number.isFinite(snapshot.asOf) ? snapshot.asOf - 100 : Date.now() - 2000;
  for (const event of journal) {
    if (event.at <= cutoff || event.pending) continue;
    if (event.deleted) byId.delete(event.id);
    else byId.set(event.id, event);
  }
  return [...byId.values()];
}

const record = vm => ({ id: vm.id, group: vm.group, host: vm.host });
function countsByHost(vms) {
  const counts = new Map();
  for (const vm of vms) counts.set(vm.host, (counts.get(vm.host) ?? 0) + 1);
  return counts;
}

function pendingActive(event, asOf) {
  const watermark = Number.isFinite(asOf) ? asOf - 100 : Date.now() - 15000;
  return event.pending && (event.at + 2500 > Date.now() || event.at > watermark);
}

function eligibleHosts(hosts, snapshot, vms, journal, group, id) {
  const occupied = new Set(vms.filter(v => v.group === group).map(v => v.host));
  const fresh = countsByHost(vms);
  const previous = countsByHost(snapshot.items);
  const reserved = new Map();
  for (const e of journal) {
    if (e.id === id || !pendingActive(e, snapshot.asOf)) continue;
    if (vms.some(v => v.id === e.id)) continue;
    if (e.group === group) occupied.add(e.host);
    reserved.set(e.host, (reserved.get(e.host) ?? 0) + 1);
  }
  const result = [];
  for (const h of hosts.items) {
    if (!validName(h.name) || occupied.has(h.name) || (h.state != null && h.state !== "active")) continue;
    const counted = fresh.get(h.name) ?? 0;
    let load = counted;
    if (Number.isInteger(h.vm_count) && h.vm_count >= 0 && !(snapshot.asOf > hosts.asOf)) {
      // If only host counts are fresh, preserve any occupancy missing from the VM view.
      load = Math.max(counted, h.vm_count + Math.min(0, counted - (previous.get(h.name) ?? 0)));
    }
    load += reserved.get(h.name) ?? 0;
    if (h.capacity != null && (!Number.isSafeInteger(h.capacity) || load >= h.capacity)) continue;
    result.push({ host: h.name, load });
  }
  return result.sort((a, b) => a.load - b.load || compareNames(a.host, b.host));
}

export async function getVM(base, id, observe, journal = []) {
  if (!validBase(base) || !validName(id)) return fail(400, "invalid request");
  const snapshot = await inventory(base, "vms", observe, timeout());
  const vm = reconcile(snapshot, journal).find(v => v.id === id);
  return vm ? reply(200, record(vm)) : fail(404, "unknown VM");
}

export async function createVM(base, id, group, observe, journal = [], checkpoint) {
  if (!validBase(base) || !validName(id) || !validName(group)) return fail(400, "invalid request");
  const deadline = timeout();
  const attempted = new Set(), excluded = new Set(), unavailableHosts = new Set();
  const unavailable = () => fail(503, "placement unavailable");
  const unresolved = new Map(), staged = new Set();
  try {
    for (let attempt = 0; attempt < 6 && Date.now() < deadline; attempt++) {
      const [hosts, snapshot] = await Promise.all([
        inventory(base, "hosts", observe, deadline), inventory(base, "vms", observe, deadline)
      ]);
      const vms = reconcile(snapshot, journal);
      const existing = vms.find(v => v.id === id);
      if (existing) {
        if (existing.group === group && attempted.has(existing.host)) {
          unresolved.clear();
          return reply(201, record(existing));
        }
        return fail(409, "VM already exists");
      }
      if (journal.some(e => e.id === id && !staged.has(e) && pendingActive(e, snapshot.asOf))) return unavailable();
      const candidates = eligibleHosts(hosts, snapshot, vms, journal, group, id);
      const target = candidates.find(c => !excluded.has(c.host));
      if (!target) return unavailableHosts.size || attempted.size ? unavailable() : fail(409, "no eligible host");
      const host = target.host;
      const intent = { id, group, host, at: Date.now(), pending: true };
      if (checkpoint) {
        journal.push(intent);
        staged.add(intent);
        await checkpoint();
      }
      const res = await call(base, "/hosts/" + encodeURIComponent(host) + "/vms", "POST", { id, group }, observe, deadline);
      if (res.status === 201) {
        unresolved.clear();
        return reply(201, { id, group, host });
      }
      if (res.status === 409) {
        // Capacity or maintenance can change between the inventory read and the start.
        if (/\b(full|capacity|draining|maintenance)\b/i.test(String(res.data?.error ?? ""))) {
          excluded.add(host);
          continue;
        }
        if (!attempted.size) return fail(409, "VM already exists");
        // A duplicate with a known host can resolve an earlier lost acknowledgement.
        if (res.data?.group !== undefined && res.data.group !== group) return fail(409, "VM already exists");
        if (attempted.has(res.data?.host)) {
          unresolved.clear();
          return reply(201, { id, group, host: res.data.host });
        }
        if (res.data?.host) return fail(409, "VM already exists");
      } else if (res.status !== 429) {
        if (!transient(res.status) && res.status !== 404 && res.status !== 423) return fail(502, "hypervisor rejected placement");
        if (transient(res.status)) {
          attempted.add(host);
          unresolved.set(host, { ...intent, at: Date.now() });
        }
        if ([503, 404, 423].includes(res.status)) {
          excluded.add(host);
          unavailableHosts.add(host);
        }
      }
      const delay = retryDelay(res.headers, 40 * (attempt + 1));
      if (delay > 1200 || Date.now() + delay >= deadline) break;
      await sleep(delay);
    }
    if (attempted.size && Date.now() < deadline) {
      const last = await inventory(base, "vms", observe, deadline);
      const vm = last.items.find(v => v.id === id && v.group === group && attempted.has(v.host));
      if (vm) { unresolved.clear(); return reply(201, record(vm)); }
    }
    return unavailable();
  } finally {
    // Fail closed on follow-up placements while inventory predates an ambiguous mutation.
    for (let i = journal.length - 1; i >= 0; i--) if (staged.has(journal[i])) journal.splice(i, 1);
    journal.push(...unresolved.values());
  }
}

export async function deleteVM(base, id, observe, journal = []) {
  if (!validBase(base) || !validName(id)) return fail(400, "invalid request");
  const deadline = timeout();
  const before = reconcile(await inventory(base, "vms", observe, deadline), journal).find(v => v.id === id);
  let ambiguous = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await call(base, "/vms/" + encodeURIComponent(id), "DELETE", null, observe, deadline);
    if (res.status === 204 || (res.status === 404 && before && ambiguous)) return reply(204);
    if (res.status === 404) return fail(404, "unknown VM");
    if (!transient(res.status)) break;
    if (res.status !== 429) ambiguous = true;
    const delay = retryDelay(res.headers, 50 * (attempt + 1));
    if (delay > 1200 || Date.now() + delay >= deadline) break;
    await sleep(delay);
  }
  return fail(503, "deletion unavailable");
}
