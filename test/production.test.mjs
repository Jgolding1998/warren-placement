// Production-fault tests for src/placement.mjs: stale snapshots (as_of), draining
// and capacity, mixed guest groups, deletes, stale load ordering and 503 handling.
// Every request is served by an in-memory mock; nothing leaves the process.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createVM, deleteVM, getVM } from "../src/placement.mjs";

const BASE = "https://challenge.warren.io";
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const ago = (ms) => Date.now() - ms;
const iso = (ms) => new Date(ago(ms)).toISOString();
const vm = (id, group, host) => ({ id, group, host });
const fill = (host, n) => Array.from({ length: n }, (_, i) => vm(`${host}-f${i}`, `${host}-solo${i}`, host));
// Journal entries as the handler writes them.
const jCreate = (id, group, host, msAgo) => ({ id, group, host, at: ago(msAgo) });
const jDelete = (id, msAgo) => ({ id, deleted: true, at: ago(msAgo) });

let up;
const realFetch = globalThis.fetch;

/**
 * hosts: [{ name, state?, capacity?, vm_count? }] (vm_count defaults to the truth)
 * vms: the truth. Stale reads are modelled with:
 *   vmsView:   { vms, as_of?, header? }   what GET /vms answers instead of the truth
 *   hostsView: { hosts, as_of?, header? } what GET /hosts answers instead of the truth
 */
function world({ hosts, vms = [], vmsView, hostsView }) {
  up = { hosts, vms: vms.map((v) => ({ ...v })), vmsView, hostsView, calls: [], faults: [], stray: [] };
  up.fault = (match, action, times = 1) => up.faults.push({ match, action, times });
  up.posts = () => up.calls.filter((c) => c.method === "POST");
  up.postedHosts = () => up.posts().map((c) => decodeURIComponent(c.path.split("/")[2]));
  up.hostOf = (id) => {
    const hits = up.vms.filter((v) => v.id === id);
    assert.ok(hits.length <= 1, `VM ${id} exists ${hits.length} times upstream`);
    return hits[0]?.host ?? null;
  };
  up.assertAntiAffinity = () => {
    const seen = new Set();
    for (const v of up.vms) {
      const k = `${v.group}@${v.host}`;
      assert.ok(!seen.has(k), `anti-affinity violated: group ${v.group} twice on ${v.host}`);
      seen.add(k);
    }
  };

  const view = (key, v, truth) => {
    if (!v) return json(200, { [key]: truth() });
    const body = { [key]: v[key] };
    if (v.as_of !== undefined) body.as_of = v.as_of;
    return json(200, body, v.header ? { "x-as-of": v.header } : {});
  };
  const route = (method, path, body) => {
    let m;
    if (method === "GET" && path === "/hosts")
      return () =>
        view("hosts", up.hostsView, () =>
          up.hosts.map((h) => ({ vm_count: up.vms.filter((v) => v.host === h.name).length, ...h })),
        );
    if (method === "GET" && path === "/vms") return () => view("vms", up.vmsView, () => up.vms.map((v) => ({ ...v })));
    if (method === "POST" && (m = path.match(/^\/hosts\/([^/]+)\/vms$/)))
      return () => {
        const host = decodeURIComponent(m[1]);
        if (!up.hosts.some((h) => h.name === host)) return json(404, { error: "no such host" });
        const existing = up.vms.find((v) => v.id === body?.id);
        if (existing) return json(409, { error: "duplicate", host: existing.host });
        up.vms.push({ id: body.id, group: body.group, host });
        return json(201, { id: body.id, group: body.group, host });
      };
    if (method === "DELETE" && (m = path.match(/^\/vms\/([^/]+)$/)))
      return () => {
        const i = up.vms.findIndex((v) => v.id === decodeURIComponent(m[1]));
        if (i < 0) return json(404, { error: "not found" });
        up.vms.splice(i, 1);
        return new Response(null, { status: 204 });
      };
    return null;
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input?.url ?? input));
    const method = String(init.method ?? "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { method, path: url.pathname, body };
    up.calls.push(call);
    const run = url.origin === BASE ? route(method, url.pathname, body) : null;
    if (!run) {
      up.stray.push(`${method} ${url.origin}${url.pathname}`);
      return json(404, { error: "not found" });
    }
    const f = up.faults.find((x) => x.times > 0 && x.match(call));
    if (!f) return run();
    f.times--;
    if (typeof f.action === "function") return f.action(run);
    return json(f.action, { error: "injected" });
  };
  return up;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  if (up) assert.deepEqual(up.stray, [], "request outside the documented upstream API");
  up = undefined;
});

const isGet = (c) => c.method === "GET";
const isPost = (c) => c.method === "POST";
const isDelete = (c) => c.method === "DELETE";
const commitThen = (status, headers) => (run) => (run(), json(status, { error: "injected" }, headers));
const settle = (p) => p.then((r) => r, (e) => ({ thrown: e }));
const created = (r) => {
  assert.ok(r instanceof Response, "must resolve to a Response");
  assert.equal(r.status, 201, `expected 201, got ${r.status}`);
};
const failsClosed = (r) => {
  if (r && "thrown" in r) return assert.ok(r.thrown instanceof Error);
  assert.ok(r instanceof Response);
  assert.ok(r.status >= 500, `expected 5xx or throw, got ${r.status}`);
};
const create = (id, group, journal = []) => createVM(BASE, id, group, undefined, journal);
const get = (id, journal = []) => getVM(BASE, id, undefined, journal);

// ---------------------------------------------------------------------------
describe("stale snapshots (as_of)", () => {
  const H = [{ name: "a" }, { name: "b" }];
  // Truth: x (g1) already on a. Upstream reads still show the world before x.
  const staleBeforeX = (extra = {}) => ({
    hosts: H,
    vms: [vm("x", "g1", "a"), ...fill("b", 2)],
    vmsView: { vms: fill("b", 2), ...extra },
    hostsView: { hosts: [{ name: "a", vm_count: 0 }, { name: "b", vm_count: 2 }], ...extra },
  });

  test("a write newer than the snapshot's as_of still blocks its host for the group", async () => {
    world(staleBeforeX({ as_of: iso(5000) }));
    created(await create("y", "g1", [jCreate("x", "g1", "a", 1000)]));
    assert.equal(up.hostOf("y"), "b");
    up.assertAntiAffinity();
  });

  test("as_of supplied as an x-as-of header is honoured", async () => {
    world(staleBeforeX({ header: iso(5000) }));
    created(await create("y", "g1", [jCreate("x", "g1", "a", 3000)]));
    assert.equal(up.hostOf("y"), "b");
  });

  test("as_of supplied as epoch milliseconds is honoured", async () => {
    world(staleBeforeX({ as_of: ago(5000) }));
    created(await create("y", "g1", [jCreate("x", "g1", "a", 3000)]));
    assert.equal(up.hostOf("y"), "b");
    up.assertAntiAffinity();
  });

  test("as_of supplied as epoch seconds is honoured", async () => {
    world(staleBeforeX({ as_of: Math.floor(ago(5000) / 1000) }));
    created(await create("y", "g1", [jCreate("x", "g1", "a", 3000)]));
    assert.equal(up.hostOf("y"), "b");
    up.assertAntiAffinity();
  });

  test("without any as_of, very recent writes are still overlaid", async () => {
    world(staleBeforeX());
    created(await create("y", "g1", [jCreate("x", "g1", "a", 300)]));
    assert.equal(up.hostOf("y"), "b");
  });

  test("unparseable as_of does not crash and keeps recent writes", async () => {
    world(staleBeforeX({ as_of: "not-a-date" }));
    created(await create("y", "g1", [jCreate("x", "g1", "a", 300)]));
    assert.equal(up.hostOf("y"), "b");
  });

  test("duplicate id is detected from the journal when the snapshot predates it", async () => {
    world(staleBeforeX({ as_of: iso(5000) }));
    const r = await create("x", "g2", [jCreate("x", "g1", "a", 1000)]);
    assert.equal(r.status, 409);
    assert.equal(up.posts().length, 0, "no upstream write for a known duplicate");
  });

  test("a snapshot newer than the journal entry is authoritative", async () => {
    // Journal remembers x on a, but a newer snapshot shows it gone.
    world({
      hosts: H,
      vms: fill("b", 1),
      vmsView: { vms: fill("b", 1), as_of: iso(500) },
      hostsView: { hosts: [{ name: "a", vm_count: 0 }, { name: "b", vm_count: 1 }], as_of: iso(500) },
    });
    created(await create("y", "g1", [jCreate("x", "g1", "a", 8000)]));
    assert.equal(up.hostOf("y"), "a");
  });

  test("getVM returns a just-created VM the stale snapshot does not list yet", async () => {
    world(staleBeforeX({ as_of: iso(5000) }));
    const r = await get("x", [jCreate("x", "g1", "a", 1000)]);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { id: "x", group: "g1", host: "a" });
  });

  test("getVM returns 404 for a just-deleted VM the stale snapshot still lists", async () => {
    world({ hosts: H, vms: [], vmsView: { vms: [vm("x", "g1", "a")], as_of: iso(5000) } });
    assert.equal((await get("x", [jDelete("x", 1000)])).status, 404);
  });

  test("getVM does not leak journal bookkeeping fields", async () => {
    world(staleBeforeX({ as_of: iso(5000) }));
    const body = await (await get("x", [jCreate("x", "g1", "a", 1000)])).json();
    assert.deepEqual(Object.keys(body).sort(), ["group", "host", "id"]);
  });
});

// ---------------------------------------------------------------------------
describe("draining and capacity", () => {
  test("a draining host is skipped even when least loaded and first alphabetically", async () => {
    world({ hosts: [{ name: "a", state: "draining" }, { name: "b" }, { name: "c" }], vms: [...fill("b", 2), ...fill("c", 1)] });
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "c");
    assert.ok(!up.postedHosts().includes("a"));
  });

  for (const state of ["maintenance", "offline", "DRAINING", "disabled"]) {
    test(`any non-active state (${state}) is treated as ineligible`, async () => {
      world({ hosts: [{ name: "a", state }, { name: "b" }], vms: fill("b", 3) });
      created(await create("y", "g1"));
      assert.equal(up.hostOf("y"), "b");
    });
  }

  test("all hosts draining: error, no upstream write", async () => {
    world({ hosts: [{ name: "a", state: "draining" }, { name: "b", state: "draining" }] });
    const r = await create("y", "g1");
    assert.ok(r.status >= 400, `got ${r.status}`);
    assert.equal(up.posts().length, 0);
  });

  test("a host at capacity is skipped", async () => {
    world({ hosts: [{ name: "a", capacity: 1 }, { name: "b", capacity: 5 }], vms: [...fill("a", 1), ...fill("b", 3)] });
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "b");
    assert.deepEqual(up.postedHosts(), ["b"]);
  });

  test("capacity 0 never receives a VM", async () => {
    world({ hosts: [{ name: "a", capacity: 0 }, { name: "b", capacity: 9 }], vms: fill("b", 4) });
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "b");
  });

  test("a host one below capacity is still eligible", async () => {
    world({ hosts: [{ name: "a", capacity: 2 }, { name: "b", capacity: 9 }], vms: [...fill("a", 1), ...fill("b", 4)] });
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "a");
  });

  test("every host full: error, no upstream write", async () => {
    world({ hosts: [{ name: "a", capacity: 1 }, { name: "b", capacity: 1 }], vms: [...fill("a", 1), ...fill("b", 1)] });
    const r = await create("y", "g1");
    assert.ok(r.status >= 400, `got ${r.status}`);
    assert.equal(up.posts().length, 0);
  });

  test("capacity accounts for writes the stale snapshot has not caught up with", async () => {
    world({
      hosts: [{ name: "a", capacity: 2 }, { name: "b", capacity: 9 }],
      vms: [...fill("a", 1), vm("x", "g7", "a"), ...fill("b", 3)],
      vmsView: { vms: [...fill("a", 1), ...fill("b", 3)], as_of: iso(5000) },
      hostsView: { hosts: [{ name: "a", capacity: 2, vm_count: 1 }, { name: "b", capacity: 9, vm_count: 3 }], as_of: iso(5000) },
    });
    created(await create("y", "g1", [jCreate("x", "g7", "a", 1000)]));
    assert.equal(up.hostOf("y"), "b");
  });

  test("capacity freed by a journaled delete is usable despite a stale vm_count", async () => {
    world({
      hosts: [{ name: "a", capacity: 1 }],
      vms: [],
      vmsView: { vms: [vm("x", "g7", "a")], as_of: iso(5000) },
      hostsView: { hosts: [{ name: "a", capacity: 1, vm_count: 1 }], as_of: iso(5000) },
    });
    created(await create("y", "g1", [jDelete("x", 1000)]));
    assert.equal(up.hostOf("y"), "a");
  });

  test("draining, capacity and anti-affinity combine: only the one legal host is used", async () => {
    world({
      hosts: [{ name: "a", state: "draining" }, { name: "b", capacity: 1 }, { name: "c" }, { name: "d" }],
      vms: [...fill("b", 1), vm("g1-c", "g1", "c"), ...fill("d", 6)],
    });
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "d");
    assert.deepEqual(up.postedHosts(), ["d"]);
  });

  test("a host that answers 503 to the write (draining not yet advertised) is bypassed", async () => {
    world({ hosts: [{ name: "a" }, { name: "b" }] });
    up.fault((c) => isPost(c) && c.path.startsWith("/hosts/a/"), 503, Infinity);
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "b");
    assert.equal(up.vms.length, 1);
  });
});

// ---------------------------------------------------------------------------
describe("mixed guest groups", () => {
  test("hosts carrying several groups only block the groups they carry", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }, { name: "c" }],
      vms: [vm("1", "g1", "a"), vm("2", "g2", "a"), vm("3", "g3", "a"), vm("4", "g2", "b"), ...fill("c", 5)],
    });
    created(await create("y", "g2"));
    assert.equal(up.hostOf("y"), "c", "g2 is on a and b, so only c is legal despite its load");
    created(await create("z", "g3"));
    assert.equal(up.hostOf("z"), "b");
    up.assertAntiAffinity();
  });

  test("groups are compared exactly (case, prefix, whitespace)", async () => {
    world({ hosts: [{ name: "a" }, { name: "b" }], vms: [vm("1", "g1", "a"), ...fill("b", 4)] });
    for (const [id, group] of [["c1", "G1"], ["c2", "g10"], ["c3", "g"], ["c4", "g1 "]]) {
      created(await create(id, group));
      assert.equal(up.hostOf(id), "a", `group ${JSON.stringify(group)} was treated as g1`);
    }
  });

  test("guests with a null or missing group count as load but block nobody", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: [{ id: "n1", group: null, host: "a" }, { id: "n2", host: "a" }, ...fill("b", 3)],
    });
    for (const [id, group] of [["c1", "null"], ["c2", "undefined"]]) {
      created(await create(id, group));
      assert.equal(up.hostOf(id), "a");
    }
  });

  test("malformed inventory rows do not crash placement", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: [],
      vmsView: { vms: [null, 7, "x", {}, { id: "k", group: "g1" }, vm("ok", "g1", "a")], as_of: iso(100) },
    });
    const r = await settle(create("y", "g1"));
    if (r instanceof Response && r.ok) assert.equal(up.hostOf("y"), "b");
    else failsClosed(r);
  });

  test("group membership is the union of snapshot and journal", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }, { name: "c" }],
      vms: [vm("1", "g1", "a"), vm("2", "g1", "b"), ...fill("c", 4)],
      vmsView: { vms: [vm("2", "g1", "b"), ...fill("c", 4)], as_of: iso(5000) },
    });
    created(await create("y", "g1", [jCreate("1", "g1", "a", 1000), jCreate("q", "g2", "c", 1000)]));
    assert.equal(up.hostOf("y"), "c");
    up.assertAntiAffinity();
  });

  test("a fully occupied group fails without blocking other groups", async () => {
    world({ hosts: [{ name: "a" }, { name: "b" }], vms: [vm("1", "g1", "a"), vm("2", "g1", "b")] });
    assert.equal((await create("y", "g1")).status, 409);
    created(await create("z", "g2"));
    assert.equal(up.hostOf("z"), "a");
  });
});

// ---------------------------------------------------------------------------
describe("deletes", () => {
  test("an id deleted a moment ago can be recreated while the snapshot still lists it", async () => {
    world({ hosts: [{ name: "a" }, { name: "b" }], vms: [], vmsView: { vms: [vm("x", "g1", "a")], as_of: iso(5000) } });
    created(await create("x", "g1", [jDelete("x", 1000)]));
    assert.equal(up.vms.length, 1);
  });

  test("a delete frees the host for its group despite the stale snapshot", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: fill("b", 3),
      vmsView: { vms: [vm("x", "g1", "a"), ...fill("b", 3)], as_of: iso(5000) },
      hostsView: { hosts: [{ name: "a", vm_count: 0 }, { name: "b", vm_count: 3 }] },
    });
    created(await create("y", "g1", [jDelete("x", 1000)]));
    assert.equal(up.hostOf("y"), "a");
  });

  test("journal order decides: create then delete is absent, delete then create is present", async () => {
    world({ hosts: [{ name: "a" }, { name: "b" }], vms: [], vmsView: { vms: [], as_of: iso(9000) } });
    assert.equal((await get("x", [jCreate("x", "g1", "a", 3000), jDelete("x", 1000)])).status, 404);
    const r = await get("x", [jCreate("x", "g1", "a", 4000), jDelete("x", 3000), jCreate("x", "g2", "b", 1000)]);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { id: "x", group: "g2", host: "b" });
  });

  test("a journaled delete does not hide an unrelated VM", async () => {
    world({ hosts: [{ name: "a" }], vms: [vm("x1", "g1", "a")], vmsView: { vms: [vm("x1", "g1", "a")], as_of: iso(5000) } });
    assert.equal((await get("x1", [jDelete("x", 1000)])).status, 200);
  });

  test("delete retried through a 503 succeeds with 204", async () => {
    world({ hosts: [{ name: "a" }], vms: [vm("x", "g1", "a")] });
    up.fault(isDelete, 503);
    assert.equal((await deleteVM(BASE, "x")).status, 204);
    assert.equal(up.hostOf("x"), null);
  });

  test("delete that committed behind a 503 is reported as 204, not 404", async () => {
    world({ hosts: [{ name: "a" }], vms: [vm("x", "g1", "a")] });
    up.fault(isDelete, commitThen(503));
    assert.equal((await deleteVM(BASE, "x")).status, 204);
  });

  test("delete of an unknown id behind a transient 503 is not reported as success", async () => {
    world({ hosts: [{ name: "a" }], vms: [] });
    up.fault(isDelete, 503);
    const r = await deleteVM(BASE, "ghost");
    assert.notEqual(r.status, 204, "a VM that never existed was reported deleted");
  });

  test("delete throttled with 429 then 404 is a plain 404", async () => {
    world({ hosts: [{ name: "a" }], vms: [] });
    up.fault(isDelete, 429);
    assert.equal((await deleteVM(BASE, "ghost")).status, 404);
  });

  test("persistent 503 on delete: 5xx, VM untouched, bounded attempts", async () => {
    world({ hosts: [{ name: "a" }], vms: [vm("x", "g1", "a")] });
    up.fault(isDelete, 503, Infinity);
    const r = await deleteVM(BASE, "x");
    assert.ok(r.status >= 500, `got ${r.status}`);
    assert.equal(up.hostOf("x"), "a");
    assert.ok(up.calls.length <= 5);
  });

  test("delete checks prior existence and only mutates the requested VM", async () => {
    world({ hosts: [{ name: "a" }], vms: [vm("x", "g1", "a")] });
    await deleteVM(BASE, "x");
    assert.deepEqual(up.calls.map((c) => `${c.method} ${c.path}`), ["GET /vms", "DELETE /vms/x"]);
  });
});

// ---------------------------------------------------------------------------
describe("stale load ordering", () => {
  test("vm_count lagging low: the fresher VM list decides", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: [...fill("a", 2), ...fill("b", 1)],
      hostsView: { hosts: [{ name: "a", vm_count: 0 }, { name: "b", vm_count: 1 }], as_of: iso(5000) },
    });
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "b");
  });

  test("vm_count lagging low: journaled writes decide", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: [...fill("a", 2), ...fill("b", 1)],
      vmsView: { vms: fill("b", 1), as_of: iso(5000) },
      hostsView: { hosts: [{ name: "a", vm_count: 0 }, { name: "b", vm_count: 1 }], as_of: iso(5000) },
    });
    const journal = fill("a", 2).map((v) => ({ ...v, at: ago(1000) }));
    created(await create("y", "g1", journal));
    assert.equal(up.hostOf("y"), "b");
  });

  test("a journaled write breaks what the stale counts show as a tie", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: [...fill("a", 1), vm("x", "g7", "a"), ...fill("b", 1)],
      vmsView: { vms: [...fill("a", 1), ...fill("b", 1)], as_of: iso(5000) },
      hostsView: { hosts: [{ name: "a", vm_count: 1 }, { name: "b", vm_count: 1 }], as_of: iso(5000) },
    });
    created(await create("y", "g1", [jCreate("x", "g7", "a", 1000)]));
    assert.equal(up.hostOf("y"), "b");
  });

  test("vm_count lagging high after journaled deletes: the host is least loaded again", async () => {
    const before = [...fill("a", 3), ...fill("b", 2)];
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: [fill("a", 3)[2], ...fill("b", 2)],
      vmsView: { vms: before, as_of: iso(5000) },
      hostsView: { hosts: [{ name: "a", vm_count: 3 }, { name: "b", vm_count: 2 }], as_of: iso(5000) },
    });
    created(await create("y", "g1", [jDelete("a-f0", 1000), jDelete("a-f1", 900)]));
    assert.equal(up.hostOf("y"), "a");
  });

  test("vm_count lagging high behind a fresher VM list", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: [...fill("a", 1), ...fill("b", 2)],
      vmsView: { vms: [...fill("a", 1), ...fill("b", 2)], as_of: iso(100) },
      hostsView: { hosts: [{ name: "a", vm_count: 3 }, { name: "b", vm_count: 2 }], as_of: iso(5000) },
    });
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "a");
  });

  test("missing or non-numeric vm_count falls back to counted VMs", async () => {
    for (const bad of [undefined, null, "n/a"]) {
      world({
        hosts: [{ name: "a" }, { name: "b" }],
        vms: [...fill("a", 2), ...fill("b", 1)],
        hostsView: { hosts: [{ name: "a", vm_count: bad }, { name: "b", vm_count: bad }] },
      });
      created(await create("y", "g1"));
      assert.equal(up.hostOf("y"), "b", `vm_count=${JSON.stringify(bad)}`);
    }
  });

  test("alphabetical tie-break survives reconciliation and upstream ordering", async () => {
    world({
      hosts: [{ name: "c" }, { name: "b" }, { name: "a" }],
      vms: [...fill("a", 1), ...fill("b", 1), ...fill("c", 1)],
      vmsView: { vms: [...fill("c", 1), ...fill("b", 1)], as_of: iso(5000) },
      hostsView: { hosts: [{ name: "c", vm_count: 1 }, { name: "b", vm_count: 1 }, { name: "a", vm_count: 0 }], as_of: iso(5000) },
    });
    created(await create("y", "g1", [{ ...fill("a", 1)[0], at: ago(1000) }]));
    assert.equal(up.hostOf("y"), "a");
  });
});

// ---------------------------------------------------------------------------
describe("503 handling", () => {
  const two = () => world({ hosts: [{ name: "a" }, { name: "b" }], vms: fill("b", 1) });

  test("inventory reads are retried through transient 503s", async () => {
    two();
    up.fault((c) => isGet(c) && c.path === "/hosts", 503, 2);
    up.fault((c) => isGet(c) && c.path === "/vms", 503, 1);
    created(await create("y", "g1"));
    assert.equal(up.hostOf("y"), "a");
  });

  test("persistent 503 on inventory fails closed with no write and bounded reads", async () => {
    two();
    up.fault(isGet, 503, Infinity);
    failsClosed(await settle(create("y", "g1")));
    assert.equal(up.posts().length, 0);
    assert.ok(up.calls.length <= 8, `${up.calls.length} upstream calls`);
  });

  test("getVM during a persistent 503 never answers 404 for an existing VM", async () => {
    world({ hosts: [{ name: "a" }], vms: [vm("x", "g1", "a")] });
    up.fault(isGet, 503, Infinity);
    failsClosed(await settle(get("x")));
  });

  test("uncommitted 503 on the write: the outcome matches upstream state", async () => {
    two();
    up.fault(isPost, 503);
    const r = await create("y", "g1");
    assert.equal(r.ok, up.hostOf("y") !== null, `status ${r.status} disagrees with upstream`);
    up.assertAntiAffinity();
  });

  test("write committed behind a 503 is recognised on re-read (201, one VM, original host)", async () => {
    two();
    up.fault(isPost, commitThen(503));
    const r = await create("y", "g1");
    created(r);
    assert.equal(up.hostOf("y"), "a");
    assert.equal((await r.json()).host, "a");
    assert.equal(up.vms.filter((v) => v.id === "y").length, 1);
  });

  test("write committed behind a 503 while the VM list is stale still resolves to 201", async () => {
    world({
      hosts: [{ name: "a" }, { name: "b" }],
      vms: fill("b", 1),
      vmsView: { vms: fill("b", 1), as_of: iso(3000) },
    });
    up.fault(isPost, commitThen(503));
    const r = await create("y", "g1");
    assert.equal(up.hostOf("y"), "a");
    created(r);
    assert.equal((await r.json()).host, "a");
  });

  test("503 from every host is reported as unavailable (5xx), not as a conflict", async () => {
    two();
    up.fault(isPost, 503, Infinity);
    const r = await create("y", "g1");
    assert.equal(up.vms.filter((v) => v.id === "y").length, 0);
    assert.ok(r.status >= 500, `outage surfaced as ${r.status}`);
    assert.ok(up.posts().length <= 6, `${up.posts().length} writes attempted`);
  });

  test("503 with a long Retry-After does not stall the request", async () => {
    two();
    up.fault(isPost, (run) => json(503, { error: "busy" }, { "Retry-After": "120" }));
    const t0 = Date.now();
    const r = await create("y", "g1");
    assert.ok(Date.now() - t0 < 3000, "waited on Retry-After");
    assert.equal(r.ok, up.hostOf("y") !== null);
  });

  test("a 503 on one host never causes a second copy on another", async () => {
    world({ hosts: [{ name: "a" }, { name: "b" }, { name: "c" }] });
    up.fault(isPost, commitThen(503));
    await create("y", "g1");
    assert.equal(up.vms.filter((v) => v.id === "y").length, 1);
    up.assertAntiAffinity();
  });
});
