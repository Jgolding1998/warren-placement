// Durable placement intent (checkpoint before POST), duplicate-after-uncertainty,
// and public handler input safety. In-memory mocks only; no network, no blob store.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createVM } from "../src/placement.mjs";
import { serialized } from "../src/state.mjs";
import handler from "../netlify/functions/api.mjs";

const BASE = "https://challenge.warren.io/hv/test";
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Minimal upstream: hosts a,b; `listed` is what GET /vms shows; `onPost(host, body, n)` answers writes. */
function upstream({ hosts = ["a", "b"], listed = () => [], onPost = () => json(201, {}) } = {}) {
  const log = [];
  let posts = 0;
  globalThis.fetch = async (input, init = {}) => {
    const { pathname } = new URL(String(input));
    const path = pathname.replace(/^\/hv\/test/, "");
    const method = init.method ?? "GET";
    if (method === "GET" && path === "/hosts") return json(200, { hosts: hosts.map((name) => ({ name, vm_count: 0 })) });
    if (method === "GET" && path === "/vms") return json(200, { vms: listed() });
    const m = path.match(/^\/hosts\/([^/]+)\/vms$/);
    if (method === "POST" && m) {
      log.push(`POST ${m[1]}`);
      return onPost(m[1], JSON.parse(init.body), ++posts);
    }
    throw new Error(`unexpected upstream call ${method} ${path}`);
  };
  return log;
}

function memoryStore(seed) {
  let row = seed && { text: JSON.stringify(seed), etag: "g0" };
  let gen = 0;
  const db = {
    refuseNext: false,
    async getWithMetadata() { return row ? { data: JSON.parse(row.text), etag: row.etag } : null; },
    async setJSON(_key, value, guard = {}) {
      const ok = !db.refuseNext && (guard.onlyIfNew ? !row : row?.etag === guard.onlyIfMatch);
      db.refuseNext = false;
      if (!ok) return { modified: false };
      row = { text: JSON.stringify(value), etag: `g${++gen}` };
      return { modified: true, etag: row.etag };
    },
    peek: () => JSON.parse(row.text),
  };
  return db;
}
const pendingFor = (journal, id) => journal.filter((e) => e.pending && e.id === id);

// ---------------------------------------------------------------------------
describe("intent is persisted before the side effect", () => {
  test("checkpoint runs before the POST and the journal already names id, group and target host", async () => {
    const journal = [];
    let atCheckpoint;
    const log = upstream();
    const r = await createVM(BASE, "vm-1", "g1", undefined, journal, async () => {
      log.push("checkpoint");
      atCheckpoint = structuredClone(journal);
    });
    assert.equal(r.status, 201);
    assert.deepEqual(log, ["checkpoint", "POST a"]);
    const [intent] = pendingFor(atCheckpoint, "vm-1");
    assert.ok(intent, "no pending intent at checkpoint time");
    assert.deepEqual([intent.group, intent.host], ["g1", "a"]);
    assert.ok(Number.isFinite(intent.at));
    assert.deepEqual(pendingFor(journal, "vm-1"), [], "a confirmed write must not leave a pending intent");
  });

  test("through the real lease: the stored record holds the intent when the POST is sent", async () => {
    const db = memoryStore({ base: BASE, journal: [], owner: null, until: 0 });
    let storedAtPost;
    upstream({ onPost: () => ((storedAtPost = db.peek()), json(201, {})) });
    const r = await serialized((state, checkpoint) => createVM(state.base, "vm-1", "g1", undefined, state.journal, checkpoint), db);
    assert.equal(r.status, 201);
    assert.equal(typeof storedAtPost.owner, "string", "lease must still be held during the POST");
    assert.deepEqual(pendingFor(storedAtPost.journal, "vm-1").map((e) => e.host), ["a"]);
    assert.deepEqual(pendingFor(db.peek().journal, "vm-1"), []);
  });

  test("every retried write is checkpointed first", async () => {
    const log = upstream({ onPost: (_h, _b, n) => (n === 1 ? json(503, {}) : json(201, {})) });
    const r = await createVM(BASE, "vm-1", "g1", undefined, [], async () => log.push("checkpoint"));
    assert.equal(r.status, 201);
    assert.deepEqual(log, ["checkpoint", "POST a", "checkpoint", "POST b"]);
  });

  test("an intent left by a crashed worker blocks its host for the group and fails the same id closed", async () => {
    const crashed = () => [{ id: "vm-0", group: "g1", host: "a", at: Date.now() - 200, pending: true }];
    let log = upstream();
    assert.equal((await createVM(BASE, "vm-1", "g1", undefined, crashed())).status, 201);
    assert.deepEqual(log, ["POST b"]);
    log = upstream();
    const same = await createVM(BASE, "vm-0", "g1", undefined, crashed());
    assert.ok(same.status >= 500, `got ${same.status}`);
    assert.deepEqual(log, [], "must not re-send a write whose earlier fate is unknown");
  });
});

// ---------------------------------------------------------------------------
describe("checkpoint failure causes no POST", () => {
  test("a throwing checkpoint aborts the create with zero writes and no leftover intent", async () => {
    const journal = [];
    const log = upstream();
    await assert.rejects(createVM(BASE, "vm-1", "g1", undefined, journal, async () => { throw new Error("store down"); }));
    assert.deepEqual(log, []);
    assert.deepEqual(pendingFor(journal, "vm-1"), []);
  });

  test("through the real lease: a refused compare-and-swap means no POST and a rejected call", async () => {
    const db = memoryStore({ base: BASE, journal: [], owner: null, until: 0 });
    const log = upstream();
    await assert.rejects(serialized(async (state, checkpoint) => {
      db.refuseNext = true; // another instance changed the record after we acquired
      return createVM(state.base, "vm-1", "g1", undefined, state.journal, checkpoint);
    }, db));
    assert.deepEqual(log, []);
  });

  test("a checkpoint that fails on the retry stops before the second POST and keeps the first as pending", async () => {
    const journal = [];
    let n = 0;
    const log = upstream({ onPost: () => json(500, {}) });
    await assert.rejects(createVM(BASE, "vm-1", "g1", undefined, journal, async () => { if (++n === 2) throw new Error("lost"); }));
    assert.deepEqual(log, ["POST a"]);
    assert.deepEqual(pendingFor(journal, "vm-1").map((e) => e.host), ["a"]);
  });
});

// ---------------------------------------------------------------------------
describe("duplicate without a host after uncertainty never fabricates success", () => {
  for (const [name, first] of [["transport error", () => { throw new TypeError("fetch failed"); }], ["500", () => json(500, {})], ["503", () => json(503, {})]]) {
    test(`${name} then bare 409, VM never visible: not 201, intent kept pending`, async () => {
      const journal = [];
      upstream({ onPost: (_h, _b, n) => (n === 1 ? first() : json(409, { error: "duplicate" })) });
      const r = await createVM(BASE, "vm-1", "g1", undefined, journal, async () => {});
      assert.notEqual(r.status, 201, "success fabricated from a 409 with no host");
      assert.ok(r.status === 409 || r.status >= 500, `got ${r.status}`);
      assert.ok(pendingFor(journal, "vm-1").length >= 1, "ambiguous write must stay reserved");
    });
  }

  test("409 naming a host we never wrote to is a plain conflict", async () => {
    upstream({ hosts: ["a", "b", "c"], onPost: (_h, _b, n) => (n === 1 ? json(500, {}) : json(409, { host: "c" })) });
    assert.equal((await createVM(BASE, "vm-1", "g1")).status, 409);
  });

  test("409 naming the host of our ambiguous write resolves to that host", async () => {
    upstream({ onPost: (_h, _b, n) => (n === 1 ? json(500, {}) : json(409, { host: "a" })) });
    const r = await createVM(BASE, "vm-1", "g1");
    assert.equal(r.status, 201);
    assert.equal((await r.json()).host, "a");
  });

  test("first-attempt 409 (no uncertainty) is always a conflict, with or without a host", async () => {
    for (const body of [{}, { host: "a" }]) {
      upstream({ onPost: () => json(409, body) });
      assert.equal((await createVM(BASE, "vm-1", "g1")).status, 409);
    }
  });
});

// ---------------------------------------------------------------------------
describe("public handler rejects bad input before touching state or upstream", () => {
  const SELF = "https://placement.test";
  const context = { waitUntil() { assert.fail("no telemetry expected for rejected input"); } };
  const send = (path, init = {}) => {
    globalThis.fetch = async () => assert.fail("handler made an outbound request");
    return handler(new Request(SELF + path, init), context);
  };
  const post = (path, body, headers = {}) => send(path, { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } });

  test("malformed or non-object create bodies are 400", async () => {
    for (const body of ["", "{", "null", "[]", '"x"', "7", '{"id":"a"}', '{"group":"g"}', '{"id":1,"group":"g"}',
      '{"id":"a/b","group":"g"}', '{"id":"..","group":"g"}', '{"id":"a","group":" "}', '{"id":"a\\u0000","group":"g"}',
      JSON.stringify({ id: "x".repeat(257), group: "g" })])
      assert.equal((await post("/vms", body)).status, 400, body.slice(0, 40));
  });

  test("oversize bodies are 400, declared or streamed", async () => {
    const big = JSON.stringify({ id: "a", group: "g", pad: "x".repeat(9000) });
    assert.equal((await post("/vms", big)).status, 400);
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const r = await send("/vms", { method: "POST", body: stream, duplex: "half" });
    assert.equal(r.status, 400);
  });

  test("reset only accepts the HTTPS challenge origin", async () => {
    for (const hypervisor of ["http://challenge.warren.io/hv/x", "https://evil.example/hv/x", "https://challenge.warren.io@evil.example/hv/x",
      "https://challenge.warren.io.evil.example/hv/x", "https://challenge.warren.io/hv/x?y=1", "https://challenge.warren.io/hv/../admin",
      "https://challenge.warren.io/hv/a%2f..%2fb", "", null, 5, {}, ["https://challenge.warren.io/hv/x"]])
      assert.equal((await post("/reset", JSON.stringify({ hypervisor }))).status, 400, JSON.stringify(hypervisor));
    assert.equal((await post("/reset", "not json")).status, 400);
  });

  test("cross-origin browser writes are refused", async () => {
    for (const Origin of ["https://evil.example", "null", "http://challenge.warren.io", "https://challenge.warren.io.evil.example"]) {
      assert.equal((await post("/vms", '{"id":"a","group":"g"}', { Origin })).status, 403, Origin);
      assert.equal((await post("/reset", '{"hypervisor":"https://challenge.warren.io/hv/x"}', { Origin })).status, 403, Origin);
      assert.equal((await send("/vms/a", { method: "DELETE", headers: { Origin } })).status, 403, Origin);
    }
  });

  test("bad ids, unknown routes and methods get 4xx without leaking details", async () => {
    for (const [path, method] of [["/vms/%E0%A4%A", "GET"], ["/vms/a%2Fb", "GET"], ["/vms/%00", "GET"], ["/vms/", "GET"]])
      assert.equal((await send(path, { method })).status, 400, path);
    for (const [path, method] of [["/vms", "GET"], ["/vms", "PUT"], ["/reset", "GET"], ["/reset", "DELETE"], ["/other", "POST"]]) {
      const r = await send(path, { method });
      assert.equal(r.status, 405, `${method} ${path}`);
      assert.ok(!(await r.text()).includes("warren.io"));
    }
  });
});
