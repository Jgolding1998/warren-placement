import { randomInt } from "node:crypto";
import { serialized, currentState, store } from "../../src/state.mjs";
import { validName, validBase, createVM, deleteVM, getVM, fail, reply } from "../../src/placement.mjs";

export const config = { path: ["/reset", "/vms", "/vms/:id"] };
const MAX_BODY = 8192;

async function readJSON(req) {
  if (Number(req.headers.get("content-length")) > MAX_BODY) return null;
  const reader = req.body?.getReader();
  if (!reader) return null;
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_BODY) { await reader.cancel(); return null; }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch { return null; }
}

function diagnostic(event) {
  const { status, path, method, data, headers } = event;
  const row = { at: Date.now(), status, method, path: path.startsWith("/vms/") ? "/vms/:id" : path };
  // Never log a base URL, full request body, user-supplied ids, or credential headers.
  for (const k of ["x-as-of", "x-warning", "retry-after", "x-incident-id", "x-request-id"]) {
    if (headers[k]) row[k] = String(headers[k]).slice(0, 200);
  }
  if (Array.isArray(data?.hosts)) row.hosts = data.hosts.slice(0, 20).map(({ name, state, capacity, vm_count, incident, reason }) =>
    ({ name, state, capacity, vm_count, incident, reason }));
  if (Array.isArray(data?.vms)) row.vmCount = data.vms.length;
  if (data?.error) row.error = String(data.error).slice(0, 120);
  return row;
}

async function handle(req, observe) {
  const { pathname } = new URL(req.url);
  const { method } = req;
  const origin = req.headers.get("origin");
  if (method !== "GET" && origin && origin !== "https://challenge.warren.io" && origin !== new URL(req.url).origin) {
    return fail(403, "untrusted browser origin");
  }
  if (pathname === "/reset" && method === "POST") {
    const base = validBase((await readJSON(req))?.hypervisor);
    if (!base || !/^\/hv\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(new URL(base).pathname)) {
      return fail(400, "invalid hypervisor");
    }
    return await serialized(async state => {
      state.base = base;
      state.journal = [];
      return reply(204);
    });
  }
  if (pathname === "/vms" && method === "POST") {
    const input = await readJSON(req);
    if (!validName(input?.id) || !validName(input?.group)) return fail(400, "id and group required");
    return await serialized(async (state, checkpoint) => {
      if (!state.base) return fail(503, "reset required");
      const result = await createVM(state.base, input.id, input.group, observe, state.journal, checkpoint);
      if (result.status === 201) state.journal.push({ ...await result.clone().json(), at: Date.now() });
      return result;
    });
  }
  if (pathname.startsWith("/vms/")) {
    let id;
    try { id = decodeURIComponent(pathname.slice(5)); } catch { return fail(400, "invalid id"); }
    if (!validName(id)) return fail(400, "invalid id");
    if (method === "GET") {
      const state = await currentState();
      return state?.base ? await getVM(state.base, id, observe, state.journal) : fail(503, "reset required");
    }
    if (method === "DELETE") return await serialized(async state => {
      if (!state.base) return fail(503, "reset required");
      const result = await deleteVM(state.base, id, observe, state.journal);
      if (result.status === 204) {
        state.journal = state.journal.filter(e => !(e.pending && e.id === id));
        state.journal.push({ id, deleted: true, at: Date.now() });
      }
      return result;
    });
  }
  return fail(405, "method not allowed");
}

export default async function handler(req, context) {
  const start = Date.now(), trace = [];
  let result;
  try {
    result = await handle(req, event => {
      if (trace.length < 24) trace.push(diagnostic(event));
    });
  } catch {
    result = fail(503, "service temporarily unavailable");
  }
  // A bounded private sample is enough for incident review. Diagnostics are off the critical path.
  if (trace.length) {
    const sample = { start, method: req.method, status: result.status, elapsed: Date.now() - start, trace };
    try { context.waitUntil(store().setJSON("recent/" + randomInt(256), sample).catch(() => {})); }
    catch { /* Telemetry must not change an API outcome. */ }
  }
  return result;
}
