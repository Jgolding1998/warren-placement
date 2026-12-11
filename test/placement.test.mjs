// Test suite for src/placement.mjs. All upstream traffic is served by an
// in-memory mock of the documented Warren API; no live requests are made.
import { test, describe, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const ALLOWED_HOST = "challenge.warren.io";
const RAW_BASE = `https://${ALLOWED_HOST}`;

let createVM, deleteVM, getVM, validBase;
let BASE = RAW_BASE;

before(async () => {
  ({ createVM, deleteVM, getVM, validBase } = await import("../src/placement.mjs"));
  BASE = validBase(RAW_BASE) ?? RAW_BASE;
});

// ---------------------------------------------------------------------------
// Upstream mock
// ---------------------------------------------------------------------------
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function makeUpstream(hostNames, seed = []) {
  const up = {
    hosts: [...hostNames],
    vms: seed.map((v) => ({ ...v })),
    calls: [], // { method, url, path }
    undocumented: [],
    badOrigin: [],
    faults: [], // { match(call), action: "commit-then-throw" | "commit-then-500" | "throw" | status number, times }
    delayMs: 0,
    fault(match, action, times = 1) {
      up.faults.push({ match, action, times });
    },
    count(method, re) {
      return up.calls.filter((c) => c.method === method && re.test(c.path)).length;
    },
    hostOf(id) {
      const hits = up.vms.filter((v) => v.id === id);
      assert.ok(hits.length <= 1, `VM ${id} exists ${hits.length} times upstream`);
      return hits[0]?.host ?? null;
    },
    assertAntiAffinity() {
      const seen = new Set();
      for (const v of up.vms) {
        const key = `${v.group}@${v.host}`;
        assert.ok(!seen.has(key), `anti-affinity violated: two VMs of group ${v.group} on ${v.host}`);
        seen.add(key);
      }
    },
  };

  function apply(method, path, body) {
    let m;
    if (method === "GET" && /\/hosts\/?$/.test(path)) {
      return () =>
        json(200, {
          hosts: up.hosts.map((name) => ({ name, vm_count: up.vms.filter((v) => v.host === name).length })),
        });
    }
    if (method === "GET" && /\/vms\/?$/.test(path)) {
      return () => json(200, { vms: up.vms.map((v) => ({ ...v })) });
    }
    if (method === "POST" && (m = path.match(/\/hosts\/([^/]+)\/vms\/?$/))) {
      const host = decodeURIComponent(m[1]);
      return () => {
        if (!up.hosts.includes(host)) return json(404, { error: "no such host" });
        if (!body || typeof body.id !== "string" || typeof body.group !== "string")
          return json(400, { error: "bad body" });
        if (up.vms.some((v) => v.id === body.id)) return json(409, { error: "duplicate" });
        up.vms.push({ id: body.id, group: body.group, host });
        return json(201, { id: body.id, group: body.group, host });
      };
    }
    if (method === "DELETE" && (m = path.match(/\/vms\/([^/]+)\/?$/))) {
      const id = decodeURIComponent(m[1]);
      return () => {
        const i = up.vms.findIndex((v) => v.id === id);
        if (i < 0) return json(404, { error: "not found" });
        up.vms.splice(i, 1);
        return new Response(null, { status: 204 });
      };
    }
    return null;
  }

  up.fetch = async (input, init = {}) => {
    const isReq = typeof Request !== "undefined" && input instanceof Request;
    const url = new URL(isReq ? input.url : String(input));
    const method = String(init.method ?? (isReq ? input.method : "GET")).toUpperCase();
    let body;
    const rawBody = init.body ?? (isReq && method !== "GET" ? await input.clone().text() : undefined);
    if (rawBody) {
      try {
        body = JSON.parse(String(rawBody));
      } catch {
        body = undefined;
      }
    }
    const call = { method, url: url.href, path: url.pathname, body };
    up.calls.push(call);
    if (url.protocol !== "https:" || url.hostname !== ALLOWED_HOST || url.username || url.password)
      up.badOrigin.push(call);

    if (up.delayMs) await new Promise((r) => setTimeout(r, up.delayMs));
    if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");

    const run = apply(method, url.pathname, body);
    if (!run) {
      up.undocumented.push(call);
      return json(404, { error: "not found" });
    }
    const f = up.faults.find((x) => x.times > 0 && x.match(call));
    if (f) {
      f.times--;
      if (f.action === "throw") throw new TypeError("fetch failed");
      if (f.action === "commit-then-throw") {
        run();
        throw new TypeError("fetch failed");
      }
      if (f.action === "commit-then-500") {
        run();
        return json(500, { error: "internal" });
      }
      return json(f.action, { error: "injected" });
    }
    return run();
  };
  return up;
}

const isPost = (c) => c.method === "POST";
const isDelete = (c) => c.method === "DELETE";

let realFetch;
let up;
function install(hostNames, seed) {
  up = makeUpstream(hostNames, seed);
  globalThis.fetch = up.fetch;
  return up;
}
beforeEach(() => {
  realFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (up) {
    assert.deepEqual(up.badOrigin.map((c) => c.url), [], "outbound request left https://challenge.warren.io");
    assert.deepEqual(
      up.undocumented.map((c) => `${c.method} ${c.path}`),
      [],
      "undocumented upstream endpoint used",
    );
  }
  up = undefined;
});

const assertResponse = (r) => assert.ok(r instanceof Response, "must resolve to a native Response");
const assertCreated = (r) => {
  assertResponse(r);
  assert.ok(r.status === 201 || r.status === 200, `expected 201 (or 200), got ${r.status}`);
};
const assertRejected = (r) => {
  assertResponse(r);
  assert.ok(r.status >= 400 && r.status < 600, `expected an error status, got ${r.status}`);
};
// src/placement.mjs signals an unreadable inventory by throwing; the HTTP handler
// maps that to 503. Either a throw or a 5xx Response counts as failing closed.
const settle = (p) => p.then((r) => r, (e) => ({ thrown: e }));
const assertFailsClosed = (r) => {
  if (r && "thrown" in r) return assert.ok(r.thrown instanceof Error);
  assertResponse(r);
  assert.ok(r.status >= 500, `expected 5xx or throw, got ${r.status}`);
};
// Stand-in for state.mjs serialized(): the module itself holds no lock.
function makeSerial() {
  let chain = Promise.resolve();
  return (fn) => {
    const p = chain.then(fn);
    chain = p.catch(() => {});
    return p;
  };
}
const seedVMs = (host, n, prefix = host) =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}-seed-${i}`, group: `${prefix}-solo-${i}`, host }));

// ---------------------------------------------------------------------------
describe("validBase", () => {
  test("accepts the HTTPS challenge origin and returns a normalized string", () => {
    for (const input of [RAW_BASE, `${RAW_BASE}/`, "HTTPS://CHALLENGE.WARREN.IO", `  ${RAW_BASE}  `.trim()]) {
      const out = validBase(input);
      assert.equal(typeof out, "string", `rejected ${input}`);
      const u = new URL(out);
      assert.equal(u.protocol, "https:");
      assert.equal(u.hostname, ALLOWED_HOST);
      assert.equal(u.username, "");
      assert.equal(u.password, "");
    }
  });

  test("normalization is stable (idempotent, slash-insensitive)", () => {
    const a = validBase(RAW_BASE);
    assert.equal(validBase(`${RAW_BASE}/`), a);
    assert.equal(validBase(a), a);
  });

  test("rejects non-HTTPS schemes", () => {
    for (const input of [
      `http://${ALLOWED_HOST}`,
      `ftp://${ALLOWED_HOST}`,
      `ws://${ALLOWED_HOST}`,
      `file:///${ALLOWED_HOST}`,
      `//${ALLOWED_HOST}`,
      ALLOWED_HOST,
      "javascript:alert(1)",
    ])
      assert.equal(validBase(input), null, `accepted ${input}`);
  });

  test("rejects other hosts and look-alikes", () => {
    for (const input of [
      "https://example.com",
      "https://warren.io",
      "https://evil.challenge.warren.io",
      "https://challenge.warren.io.evil.example",
      "https://challenge.warren.io@evil.example",
      "https://evil.example/challenge.warren.io",
      "https://evil.example#challenge.warren.io",
      "https://evil.example?challenge.warren.io",
      "https://evil.example\\@challenge.warren.io",
      "https://challenge-warren.io",
      "https://challengeXwarren.io",
      "https://127.0.0.1",
      "https://localhost",
      "https://[::1]",
      "https://169.254.169.254",
    ])
      assert.equal(validBase(input), null, `accepted ${input}`);
  });

  test("rejects embedded credentials", () => {
    assert.equal(validBase(`https://user:pw@${ALLOWED_HOST}`), null);
    assert.equal(validBase(`https://user@${ALLOWED_HOST}`), null);
  });

  test("rejects non-string and malformed input without throwing", () => {
    for (const input of [undefined, null, "", "   ", 42, {}, [], true, "not a url", "https://", "https:///x"])
      assert.equal(validBase(input), null, `accepted ${JSON.stringify(input)}`);
  });
});

// ---------------------------------------------------------------------------
describe("createVM placement", () => {
  test("places on the least-loaded host", async () => {
    install(["a", "b", "c"], [...seedVMs("a", 3), ...seedVMs("b", 1), ...seedVMs("c", 2)]);
    const r = await createVM(BASE, "vm-1", "g1");
    assertCreated(r);
    assert.equal(up.hostOf("vm-1"), "b");
    assert.equal(up.count("POST", /\/vms\/?$/), 1, "exactly one upstream write");
  });

  test("sends {id, group} to POST /hosts/{host}/vms", async () => {
    install(["a"]);
    assertCreated(await createVM(BASE, "vm-1", "g1"));
    const post = up.calls.find(isPost);
    assert.match(post.path, /\/hosts\/a\/vms\/?$/);
    assert.deepEqual(post.body, { id: "vm-1", group: "g1" });
  });

  test("breaks load ties alphabetically, independent of upstream ordering", async () => {
    install(["c", "b", "a"], [...seedVMs("c", 1), ...seedVMs("b", 1), ...seedVMs("a", 1)]);
    assertCreated(await createVM(BASE, "vm-1", "g1"));
    assert.equal(up.hostOf("vm-1"), "a");
  });

  test("tie-break is among least-loaded hosts only", async () => {
    install(["a", "b", "c"], [...seedVMs("a", 2), ...seedVMs("b", 1), ...seedVMs("c", 1)]);
    assertCreated(await createVM(BASE, "vm-1", "g1"));
    assert.equal(up.hostOf("vm-1"), "b");
  });

  test("anti-affinity: never co-locates two VMs of one group, even on the least-loaded host", async () => {
    install(
      ["a", "b", "c"],
      [{ id: "g1-a", group: "g1", host: "a" }, ...seedVMs("b", 3), ...seedVMs("c", 2)],
    );
    assertCreated(await createVM(BASE, "vm-1", "g1"));
    assert.equal(up.hostOf("vm-1"), "c");
    up.assertAntiAffinity();
  });

  test("anti-affinity overrides the alphabetical tie-break", async () => {
    install(["a", "b", "c"], [{ id: "g1-a", group: "g1", host: "a" }, ...seedVMs("b", 1), ...seedVMs("c", 1)]);
    assertCreated(await createVM(BASE, "vm-1", "g1"));
    assert.equal(up.hostOf("vm-1"), "b");
  });

  test("other groups do not affect anti-affinity", async () => {
    install(["a", "b"], [{ id: "g2-a", group: "g2", host: "a" }, ...seedVMs("b", 2)]);
    assertCreated(await createVM(BASE, "vm-1", "g1"));
    assert.equal(up.hostOf("vm-1"), "a");
  });

  test("sequential creates of one group spread across hosts, then report full", async () => {
    install(["a", "b", "c"]);
    for (const [id, host] of [["v1", "a"], ["v2", "b"], ["v3", "c"]]) {
      assertCreated(await createVM(BASE, id, "g1"));
      assert.equal(up.hostOf(id), host);
    }
    const r = await createVM(BASE, "v4", "g1");
    assertRejected(r);
    assert.equal(up.hostOf("v4"), null, "must not place when every host holds the group");
    assert.equal(up.vms.length, 3);
    up.assertAntiAffinity();
  });

  test("full: no eligible host means an error and no upstream write", async () => {
    install(["a", "b"], [{ id: "x", group: "g1", host: "a" }, { id: "y", group: "g1", host: "b" }]);
    const r = await createVM(BASE, "vm-1", "g1");
    assertRejected(r);
    assert.notEqual(r.status, 404);
    assert.equal(up.calls.filter(isPost).length, 0, "no POST when the group is on every host");
  });

  test("full: zero hosts upstream", async () => {
    install([]);
    assertRejected(await createVM(BASE, "vm-1", "g1"));
    assert.equal(up.vms.length, 0);
  });

  test("duplicate id returns 409 and leaves the original untouched", async () => {
    install(["a", "b"], [{ id: "vm-1", group: "g1", host: "b" }]);
    const r = await createVM(BASE, "vm-1", "g1");
    assertResponse(r);
    assert.equal(r.status, 409);
    assert.equal(up.hostOf("vm-1"), "b");
    assert.equal(up.vms.length, 1);
  });

  test("duplicate id is global: 409 even with a different group", async () => {
    install(["a", "b"], [{ id: "vm-1", group: "g1", host: "a" }]);
    const r = await createVM(BASE, "vm-1", "other-group");
    assert.equal(r.status, 409);
    assert.deepEqual(up.vms, [{ id: "vm-1", group: "g1", host: "a" }]);
  });

  test("duplicate takes precedence over full", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
    assert.equal((await createVM(BASE, "vm-1", "g1")).status, 409);
  });

  test("ids needing URL encoding round-trip without altering the request path", async () => {
    install(["a"]);
    const id = "vm 1/../x?y#z";
    const r = await createVM(BASE, id, "g1");
    assertResponse(r);
    if (r.ok) {
      assert.equal(up.hostOf(id), "a");
      assertResponse(await deleteVM(BASE, id));
      assert.equal(up.hostOf(id), null, "delete must target the encoded id");
    } else {
      assert.equal(up.vms.length, 0); // rejecting such ids outright is acceptable
    }
  });
});

// ---------------------------------------------------------------------------
describe("ambiguous writes and upstream faults", () => {
  for (const action of ["commit-then-throw", "commit-then-500"]) {
    test(`create: write committed upstream but reported as failure (${action}) is reconciled to success`, async () => {
      install(["a", "b"]);
      up.fault(isPost, action);
      const r = await createVM(BASE, "vm-1", "g1");
      assertCreated(r); // a blind retry would see 409 and wrongly report duplicate
      assert.equal(up.hostOf("vm-1"), "a");
      assert.equal(up.vms.length, 1, "must not double-place after an ambiguous write");
      up.assertAntiAffinity();
    });
  }

  test("create: reconciled response describes the host that actually holds the VM", async () => {
    install(["a", "b"]);
    up.fault(isPost, "commit-then-throw");
    const r = await createVM(BASE, "vm-1", "g1");
    assertCreated(r);
    const body = await r.json().catch(() => null);
    if (body && "host" in body) assert.equal(body.host, "a");
  });

  for (const action of ["throw", 500, 503]) {
    test(`create: uncommitted write failure (${action}) never leaves inconsistent state`, async () => {
      install(["a", "b"]);
      up.fault(isPost, action);
      const r = await createVM(BASE, "vm-1", "g1");
      assertResponse(r);
      assert.notEqual(r.status, 409, "a VM that was never created is not a duplicate");
      if (r.ok) assert.notEqual(up.hostOf("vm-1"), null, "reported success but VM is absent");
      else assert.equal(up.hostOf("vm-1"), null, "reported failure but VM exists");
      up.assertAntiAffinity();
    });
  }

  test("create: persistent upstream failure yields a 5xx Response, not a throw or a false success", async () => {
    install(["a", "b"]);
    up.fault(isPost, 500, Infinity);
    const r = await createVM(BASE, "vm-1", "g1");
    assertResponse(r);
    assert.ok(r.status >= 500, `expected 5xx, got ${r.status}`);
    assert.equal(up.vms.length, 0);
    assert.ok(up.calls.length < 50, `unbounded retrying: ${up.calls.length} upstream calls`);
  });

  for (const action of ["throw", 500, 503]) {
    test(`create: read fault on GET (${action}) resolves to a Response with consistent state`, async () => {
      install(["a", "b"], seedVMs("a", 1));
      up.fault((c) => c.method === "GET", action);
      const r = await createVM(BASE, "vm-1", "g1");
      assertResponse(r);
      if (r.ok) assert.equal(up.hostOf("vm-1"), "b", "placement after a retried read must still be least-load");
      else {
        assert.ok(r.status >= 500, `read fault surfaced as ${r.status}`);
        assert.equal(up.hostOf("vm-1"), null);
      }
    });
  }

  test("create: malformed upstream JSON does not throw or place blindly", async () => {
    install(["a"]);
    const inner = up.fetch;
    globalThis.fetch = async (input, init) => {
      const res = await inner(input, init);
      const method = String(init?.method ?? "GET").toUpperCase();
      return method === "GET" ? new Response("<html>oops</html>", { status: 200 }) : res;
    };
    assertFailsClosed(await settle(createVM(BASE, "vm-1", "g1")));
    assert.equal(up.vms.length, 0);
  });

  test("create: stale host load (vm_count disagreeing with /vms) never breaks anti-affinity", async () => {
    install(["a", "b"], [{ id: "g1-a", group: "g1", host: "a" }, ...seedVMs("b", 2)]);
    const inner = up.fetch;
    globalThis.fetch = async (input, init) => {
      const res = await inner(input, init);
      if (/\/hosts\/?$/.test(new URL(String(input?.url ?? input)).pathname) && !init?.method) {
        return json(200, { hosts: [{ name: "a", vm_count: 0 }, { name: "b", vm_count: 2 }] });
      }
      return res;
    };
    const r = await createVM(BASE, "vm-1", "g1");
    assertResponse(r);
    if (r.ok) assert.equal(up.hostOf("vm-1"), "b");
    up.assertAntiAffinity();
  });

  test(
    "create: a definite upstream 409 (id taken by another writer after our read) is not reported as success",
    {},
    async () => {
      install(["a", "b"]);
      const inner = up.fetch;
      let raced = false;
      globalThis.fetch = async (input, init) => {
        if (!raced && String(init?.method).toUpperCase() === "POST") {
          raced = true;
          up.vms.push({ id: "vm-1", group: "g1", host: "b" });
        }
        return inner(input, init);
      };
      const r = await createVM(BASE, "vm-1", "g1");
      assertResponse(r);
      assert.equal(r.status, 409);
      assert.equal(up.vms.length, 1);
    },
  );

  test("delete: committed-then-failed delete is not reported as a server error", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
    up.fault(isDelete, "commit-then-throw");
    const r = await deleteVM(BASE, "vm-1");
    assertResponse(r);
    assert.equal(up.hostOf("vm-1"), null);
    assert.ok(r.status < 500, `VM is gone but caller was told ${r.status}`);
  });

  test("delete: transient failure resolves to a Response matching upstream state", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
    up.fault(isDelete, 503);
    const r = await deleteVM(BASE, "vm-1");
    assertResponse(r);
    if (r.ok) assert.equal(up.hostOf("vm-1"), null);
    else assert.equal(up.hostOf("vm-1"), "a");
  });
});

// ---------------------------------------------------------------------------
describe("concurrency (callers serialized, as the handler does via state.mjs)", () => {
  let serial;
  beforeEach(() => {
    serial = makeSerial();
  });

  test("concurrent creates in one group never share a host", async () => {
    install(["a", "b", "c"]);
    up.delayMs = 5;
    const rs = await Promise.all(["v1", "v2", "v3"].map((id) => serial(() => createVM(BASE, id, "g1"))));
    rs.forEach(assertResponse);
    up.assertAntiAffinity();
    for (const [i, id] of ["v1", "v2", "v3"].entries())
      assert.equal(rs[i].ok, up.hostOf(id) !== null, `${id}: status ${rs[i].status} disagrees with upstream`);
  });

  test("concurrent creates racing for the last eligible host: exactly one wins", async () => {
    install(["a", "b"], [{ id: "x", group: "g1", host: "a" }]);
    up.delayMs = 5;
    const rs = await Promise.all([serial(() => createVM(BASE, "v1", "g1")), serial(() => createVM(BASE, "v2", "g1"))]);
    rs.forEach(assertResponse);
    up.assertAntiAffinity();
    assert.equal(rs.filter((r) => r.ok).length, 1, `statuses: ${rs.map((r) => r.status)}`);
    assert.equal(up.vms.filter((v) => v.group === "g1").length, 2);
  });

  test("concurrent creates with the same id: one success, one 409, one VM", async () => {
    install(["a", "b"]);
    up.delayMs = 5;
    const rs = await Promise.all([serial(() => createVM(BASE, "dup", "g1")), serial(() => createVM(BASE, "dup", "g1"))]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [rs.find((r) => r.ok)?.status ?? 201, 409].sort());
    assert.equal(up.vms.filter((v) => v.id === "dup").length, 1);
  });

  test("concurrent creates in different groups balance load", async () => {
    install(["a", "b"]);
    up.delayMs = 5;
    const rs = await Promise.all([serial(() => createVM(BASE, "v1", "g1")), serial(() => createVM(BASE, "v2", "g2"))]);
    rs.forEach(assertCreated);
    assert.deepEqual([up.hostOf("v1"), up.hostOf("v2")].sort(), ["a", "b"]);
  });

  test("a failed operation releases any lock (later calls still complete)", async () => {
    install(["a"]);
    up.fault(() => true, "throw", 3);
    await settle(serial(() => createVM(BASE, "v1", "g1")));
    up.faults.length = 0;
    const r = await Promise.race([
      serial(() => createVM(BASE, "v2", "g2")),
      new Promise((res) => setTimeout(() => res("timeout"), 5000).unref()),
    ]);
    assert.notEqual(r, "timeout", "lock was not released after a failure");
    assertResponse(r);
  });
});

// ---------------------------------------------------------------------------
describe("getVM", () => {
  test("returns 200 with id, group and host", async () => {
    install(["a", "b"], [{ id: "vm-1", group: "g1", host: "b" }, { id: "vm-2", group: "g2", host: "a" }]);
    const r = await getVM(BASE, "vm-1");
    assertResponse(r);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.id, "vm-1");
    assert.equal(body.group, "g1");
    assert.equal(body.host, "b");
  });

  test("returns 404 for an unknown id", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
    const r = await getVM(BASE, "nope");
    assertResponse(r);
    assert.equal(r.status, 404);
  });

  test("matches ids exactly (no prefix or prototype-key matches)", async () => {
    install(["a"], [{ id: "vm-10", group: "g1", host: "a" }]);
    for (const id of ["vm-1", "VM-10", "__proto__", "constructor", "toString"])
      assert.equal((await getVM(BASE, id)).status, 404, `matched ${id}`);
  });

  test("sees a VM created through createVM, and performs no writes", async () => {
    install(["a", "b"]);
    assertCreated(await createVM(BASE, "vm-1", "g1"));
    const writesBefore = up.calls.filter((c) => c.method !== "GET").length;
    const body = await (await getVM(BASE, "vm-1")).json();
    assert.equal(body.host, up.hostOf("vm-1"));
    assert.equal(up.calls.filter((c) => c.method !== "GET").length, writesBefore);
  });

  test("upstream failure fails closed (5xx or throw), never a false 404", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
    up.fault((c) => c.method === "GET", 500, Infinity);
    assertFailsClosed(await settle(getVM(BASE, "vm-1")));
  });
});

// ---------------------------------------------------------------------------
describe("deleteVM", () => {
  test("deletes an existing VM (204) via DELETE /vms/{id}", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }, { id: "vm-2", group: "g1", host: "a" }]);
    const r = await deleteVM(BASE, "vm-1");
    assertResponse(r);
    assert.ok(r.status === 204 || r.status === 200, `got ${r.status}`);
    assert.deepEqual(up.vms.map((v) => v.id), ["vm-2"]);
    assert.equal((await getVM(BASE, "vm-1")).status, 404);
  });

  test("returns 404 for an unknown id and deletes nothing", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
    const r = await deleteVM(BASE, "nope");
    assertResponse(r);
    assert.equal(r.status, 404);
    assert.equal(up.vms.length, 1);
  });

  test("second delete of the same id is 404", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
    assert.ok((await deleteVM(BASE, "vm-1")).ok);
    assert.equal((await deleteVM(BASE, "vm-1")).status, 404);
  });

  test("delete frees the host for the group and the id for reuse", async () => {
    install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
    assertRejected(await createVM(BASE, "vm-2", "g1"));
    assert.ok((await deleteVM(BASE, "vm-1")).ok);
    assertCreated(await createVM(BASE, "vm-2", "g1"));
    assertCreated(await createVM(BASE, "vm-1", "g2"));
    up.assertAntiAffinity();
  });
});

// ---------------------------------------------------------------------------
describe("outbound request safety", () => {
  test("a disallowed base never triggers a fetch", async () => {
    for (const bad of [
      "http://challenge.warren.io",
      "https://evil.example",
      "https://challenge.warren.io@evil.example",
      "https://challenge.warren.io.evil.example",
      "",
      null,
    ]) {
      install(["a"], [{ id: "vm-1", group: "g1", host: "a" }]);
      const results = await Promise.allSettled([
        createVM(bad, "vm-2", "g2"),
        getVM(bad, "vm-1"),
        deleteVM(bad, "vm-1"),
      ]);
      assert.equal(up.calls.length, 0, `fetch issued for base ${JSON.stringify(bad)}`);
      for (const s of results) if (s.status === "fulfilled") assertRejected(s.value);
      up = undefined; // nothing left for the afterEach origin check
    }
  });

  test("hostile ids cannot redirect requests to another origin or endpoint", async () => {
    for (const id of ["../hosts", "..%2f..%2fhosts", "//evil.example/x", "@evil.example", "x?y=1", "x#frag", "\\\\evil.example"]) {
      install(["a", "b"], [{ id: "keep", group: "g1", host: "a" }]);
      for (const op of [() => getVM(BASE, id), () => deleteVM(BASE, id), () => createVM(BASE, id, "g9")]) {
        const s = (await Promise.allSettled([op()]))[0];
        if (s.status === "fulfilled") assertResponse(s.value);
      }
      assert.deepEqual(up.badOrigin, [], `id ${id} escaped the allowed origin`);
      assert.deepEqual(up.undocumented.map((c) => c.path), [], `id ${id} reached an undocumented path`);
      assert.equal(up.hostOf("keep"), "a", `id ${id} affected another VM`);
    }
  });

  test("hostile host names from upstream cannot redirect the write", async () => {
    install(["../../vms", "z"]);
    const r = await createVM(BASE, "vm-1", "g1");
    assertResponse(r);
    assert.deepEqual(up.badOrigin, []);
    for (const c of up.calls.filter(isPost)) assert.match(c.path, /\/hosts\/[^/]+\/vms\/?$/);
  });

  test("error responses do not echo the upstream base URL", async () => {
    install(["a"]);
    up.fault(() => true, "throw", Infinity);
    const r = await settle(createVM(BASE, "vm-1", "g1"));
    assertFailsClosed(r);
    const text = "thrown" in r ? String(r.thrown.stack) + JSON.stringify(r.thrown) : await r.text();
    assert.ok(!text.includes(ALLOWED_HOST), "error leaks the upstream origin");
  });
});
