// Tests for the real serialized(fn, db) lease in src/state.mjs, run against an
// in-memory compare-and-swap store. No network and no Netlify Blobs access.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick, setTimeout as sleep } from "node:timers/promises";
import { serialized } from "../src/state.mjs";

const KEY = "control";

/** In-memory store with the two calls serialized() uses, with ETag generations. */
function memoryStore(seed) {
  const rows = new Map(); // key -> { text, etag }
  let generation = 0;
  const db = {
    writes: [], // { key, guard, modified }
    reads: 0,
    onSet: null, // optional async hook (key, value, guard) run before the compare
    async getWithMetadata(key, opts) {
      db.reads++;
      await tick();
      const row = rows.get(key);
      if (!row) return null;
      assert.equal(opts?.type, "json", "control state must be read as JSON");
      return { data: JSON.parse(row.text), etag: row.etag, metadata: {} };
    },
    async setJSON(key, value, guard = {}) {
      await tick();
      if (db.onSet) await db.onSet(key, value, guard);
      const row = rows.get(key);
      const ok = guard.onlyIfNew ? !row : guard.onlyIfMatch !== undefined ? row?.etag === guard.onlyIfMatch : true;
      db.writes.push({ key, guard: Object.keys(guard)[0] ?? "none", modified: ok });
      if (!ok) return { modified: false };
      const etag = `"g${++generation}"`;
      rows.set(key, { text: JSON.stringify(value), etag });
      return { modified: true, etag };
    },
    // Test-side helpers (not part of the store contract).
    peek: (key = KEY) => (rows.has(key) ? JSON.parse(rows.get(key).text) : undefined),
    etag: (key = KEY) => rows.get(key)?.etag,
    force(key, value) {
      rows.set(key, { text: JSON.stringify(value), etag: `"g${++generation}"` });
    },
    keys: () => [...rows.keys()],
  };
  if (seed !== undefined) db.force(KEY, seed);
  return db;
}

const free = (extra = {}) => ({ base: null, journal: [], owner: null, until: 0, ...extra });
const event = (id, msAgo = 0) => ({ id, group: "g", host: "h", at: Date.now() - msAgo });
const within = (p, ms, what) =>
  Promise.race([p, sleep(ms, undefined, { ref: false }).then(() => assert.fail(`${what} did not finish in ${ms} ms`))]);

// ---------------------------------------------------------------------------
describe("acquire and release", () => {
  test("first use creates the control record with onlyIfNew and returns fn's result", async () => {
    const db = memoryStore();
    let seen;
    const out = await serialized(async (state) => ((seen = structuredClone(state)), "result"), db);
    assert.equal(out, "result");
    assert.equal(seen.base, null);
    assert.deepEqual(seen.journal, []);
    assert.equal(db.writes[0].guard, "onlyIfNew");
    assert.deepEqual(db.keys(), [KEY], "only the 'control' key is used");
    const after = db.peek();
    assert.ok(!after.owner, "lease must be released");
    assert.ok(!(after.until > Date.now()), "released lease must not look live");
  });

  test("while fn runs the stored record names a live owner with a bounded lease", async () => {
    const db = memoryStore(free({ base: "B" }));
    await serialized(async () => {
      const held = db.peek();
      assert.equal(typeof held.owner, "string");
      assert.ok(held.owner.length >= 16, "owner token should be unguessable");
      assert.ok(held.until > Date.now(), "lease must be in the future");
      assert.ok(held.until < Date.now() + 120000, "lease must be bounded");
      assert.equal(held.base, "B");
    }, db);
  });

  test("every write is conditional (no blind overwrite of the control record)", async () => {
    const db = memoryStore(free());
    await serialized(async () => {}, db);
    assert.ok(db.writes.length >= 2);
    for (const w of db.writes) assert.notEqual(w.guard, "none", "unconditional write to control");
  });

  test("state changed by fn is persisted on release and seen by the next holder", async () => {
    const db = memoryStore(free({ base: "B1" }));
    await serialized(async (state) => {
      state.base = "B2";
      state.journal.push(event("vm-1"));
    }, db);
    assert.equal(db.peek().base, "B2");
    await serialized(async (state) => {
      assert.equal(state.base, "B2");
      assert.deepEqual(state.journal.map((e) => e.id), ["vm-1"]);
    }, db);
  });

  test("journal entries older than the retention window are pruned, recent ones kept", async () => {
    const db = memoryStore(free({ journal: [event("old", 10 * 60 * 1000), event("recent", 1000)] }));
    await serialized(async (state) => assert.deepEqual(state.journal.map((e) => e.id), ["recent"]), db);
    assert.deepEqual(db.peek().journal.map((e) => e.id), ["recent"]);
  });

  for (const journal of [null, "x", 7, {}]) {
    test(`malformed stored journal (${JSON.stringify(journal)}) does not wedge the service`, async () => {
      const db = memoryStore(free({ base: "B", journal }));
      await within(serialized(async (state) => {
        assert.deepEqual(state.journal, []);
        assert.equal(state.base, "B");
      }, db), 2000, "acquire");
    });
  }

  test("a record without lease fields (e.g. written by an older version) is acquirable", async () => {
    const db = memoryStore({ base: "B" });
    await within(serialized(async (state) => assert.equal(state.base, "B"), db), 2000, "acquire");
  });
});

// ---------------------------------------------------------------------------
describe("concurrency", () => {
  test("concurrent callers never overlap and no update is lost", async () => {
    const db = memoryStore();
    let active = 0;
    let peak = 0;
    const order = [];
    const results = await within(
      Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          serialized(async (state) => {
            peak = Math.max(peak, ++active);
            const seenBefore = state.journal.length;
            await sleep(5);
            state.journal.push(event(`vm-${i}`));
            order.push(seenBefore);
            active--;
            return i;
          }, db),
        ),
      ),
      10000,
      "8 queued operations",
    );
    assert.equal(peak, 1, "two holders ran at once");
    assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7], "each caller gets its own result");
    assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7], "each holder must see all earlier holders' writes");
    assert.equal(db.peek().journal.length, 8);
    assert.ok(!db.peek().owner);
  });

  test("when two callers read the same ETag, exactly one acquires", async () => {
    const db = memoryStore(free());
    let acquired = 0;
    let readers = 0;
    let release;
    const bothRead = new Promise((r) => (release = r));
    const realGet = db.getWithMetadata;
    db.getWithMetadata = async (...a) => {
      const out = await realGet(...a);
      if (++readers === 2) release();
      if (readers <= 2) await bothRead; // hold the first two reads until both have the same view
      return out;
    };
    let active = 0;
    const run = () =>
      serialized(async () => {
        acquired++;
        assert.equal(++active, 1, "both contenders entered with the same generation");
        await sleep(20);
        active--;
      }, db);
    await within(Promise.all([run(), run()]), 5000, "two contenders");
    assert.equal(acquired, 2);
    assert.ok(db.writes.some((w) => !w.modified), "the losing compare-and-swap must have been refused");
  });

  test("a live foreign lease is respected until it expires", async () => {
    const until = Date.now() + 400;
    const db = memoryStore(free({ base: "B", owner: "someone-else", until }));
    let enteredAt = 0;
    await within(serialized(async (state) => {
      enteredAt = Date.now();
      assert.equal(state.base, "B", "takeover must keep the configured base");
    }, db), 5000, "takeover after expiry");
    assert.ok(enteredAt >= until, `entered ${until - enteredAt} ms before the foreign lease expired`);
  });

  test("an expired lease from a crashed holder is taken over at once, keeping base and journal", async () => {
    const db = memoryStore(free({ base: "B", journal: [event("vm-1", 500)], owner: "crashed", until: Date.now() - 1 }));
    const t0 = Date.now();
    await serialized(async (state) => {
      assert.equal(state.base, "B");
      assert.deepEqual(state.journal.map((e) => e.id), ["vm-1"]);
      assert.notEqual(db.peek().owner, "crashed");
    }, db);
    assert.ok(Date.now() - t0 < 1000, "takeover of an expired lease should not wait");
  });

  test("separate stores do not share lock state", async () => {
    const a = memoryStore(free({ base: "A" }));
    const b = memoryStore(free({ base: "B" }));
    await serialized(async (sa) => {
      await within(serialized(async (sb) => {
        assert.equal(sb.base, "B");
        sb.journal.push(event("only-b"));
      }, b), 2000, "lock in another store");
      assert.equal(sa.base, "A");
    }, a);
    assert.deepEqual(a.peek().journal, []);
    assert.equal(b.peek().journal.length, 1);
  });
});

// ---------------------------------------------------------------------------
describe("lock release on throw", () => {
  test("fn's own error propagates and the lease is released", async () => {
    const db = memoryStore(free({ base: "B" }));
    const boom = new Error("boom");
    await assert.rejects(serialized(async () => { throw boom; }, db), (e) => e === boom);
    assert.ok(!db.peek().owner, "lease left held after a throw");
    assert.equal(db.peek().base, "B");
  });

  test("a synchronous throw from fn also releases", async () => {
    const db = memoryStore(free());
    await assert.rejects(serialized(() => { throw new TypeError("sync"); }, db), TypeError);
    assert.ok(!db.peek().owner);
  });

  test("the next caller acquires promptly after a failure", async () => {
    const db = memoryStore(free());
    await assert.rejects(serialized(async () => { throw new Error("x"); }, db));
    const t0 = Date.now();
    assert.equal(await within(serialized(async () => "ok", db), 2000, "acquire after failure"), "ok");
    assert.ok(Date.now() - t0 < 1000, "had to wait for the failed holder's lease to expire");
  });

  test("journal entries recorded before a throw are kept (pending writes must survive)", async () => {
    const db = memoryStore(free());
    await assert.rejects(serialized(async (state) => {
      state.journal.push({ ...event("vm-1"), pending: true });
      throw new Error("deadline");
    }, db));
    assert.deepEqual(db.peek().journal.map((e) => [e.id, e.pending]), [["vm-1", true]]);
  });

  test("a failing waiter does not break callers queued behind it", async () => {
    const db = memoryStore(free());
    const settled = await within(Promise.allSettled([
      serialized(async () => { await sleep(10); return 1; }, db),
      serialized(async () => { throw new Error("mid"); }, db),
      serialized(async () => 3, db),
    ]), 5000, "queue with a failing member");
    assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected", "fulfilled"]);
    assert.ok(!db.peek().owner);
  });
});

// ---------------------------------------------------------------------------
describe("stale generation / ETag safety", () => {
  const usurp = (db, extra = {}) =>
    db.force(KEY, { base: "NEW", journal: [event("theirs")], owner: "usurper", until: Date.now() + 60000, ...extra });

  test("a holder whose lease was taken over does not overwrite the new holder's record", async () => {
    const db = memoryStore(free({ base: "OLD" }));
    await serialized(async (state) => {
      usurp(db);
      state.base = "STALE";
      state.journal.push(event("mine"));
    }, db).catch(() => {});
    const now = db.peek();
    assert.equal(now.owner, "usurper", "stale holder released someone else's lease");
    assert.equal(now.base, "NEW", "stale holder overwrote newer state");
    assert.deepEqual(now.journal.map((e) => e.id), ["theirs"]);
  });

  test("a lost lease is surfaced to the caller rather than reported as a clean success", async () => {
    const db = memoryStore(free());
    await assert.rejects(serialized(async () => { usurp(db); return "done"; }, db), Error);
  });

  test("losing the lease does not hide fn's own error behind a different one silently", async () => {
    const db = memoryStore(free());
    const err = await serialized(async () => { usurp(db); throw new Error("original"); }, db).then(() => null, (e) => e);
    assert.ok(err instanceof Error, "must reject");
    assert.equal(db.peek().owner, "usurper");
  });

  test("release is conditional on the generation obtained at acquire, not on a re-read", async () => {
    const db = memoryStore(free());
    let acquiredEtag;
    await serialized(async () => { acquiredEtag = db.etag(); }, db);
    const release = db.writes.at(-1);
    assert.equal(release.guard, "onlyIfMatch");
    assert.equal(release.modified, true);
    assert.notEqual(db.etag(), acquiredEtag, "release must advance the generation");
  });

  test("a same-content rewrite by another actor (new ETag, same JSON) still invalidates the lease", async () => {
    const db = memoryStore(free());
    await serialized(async () => { db.force(KEY, db.peek()); }, db).catch(() => {});
    assert.equal(typeof db.peek().owner, "string", "release went through despite a changed generation");
  });

  test("acquire retries after a refused compare-and-swap instead of running fn unlocked", async () => {
    const db = memoryStore(free());
    let interfered = false;
    db.onSet = async (key, value) => {
      if (!interfered && value.owner) {
        interfered = true;
        db.force(KEY, free({ base: "CHANGED" })); // record changes between read and write
      }
    };
    let runs = 0;
    await within(serialized(async (state) => {
      runs++;
      assert.equal(state.base, "CHANGED", "fn ran on the stale read");
    }, db), 3000, "retry after refused CAS");
    assert.equal(runs, 1);
    assert.equal(db.writes[0].modified, false);
  });

  test("first-use race: onlyIfNew refused because another instance created the record", async () => {
    const db = memoryStore();
    let once = false;
    db.onSet = async (key, value, guard) => {
      if (!once && guard.onlyIfNew) {
        once = true;
        db.force(KEY, free({ base: "THEIRS" }));
      }
    };
    await within(serialized(async (state) => assert.equal(state.base, "THEIRS"), db), 3000, "first-use race");
  });
});

// ---------------------------------------------------------------------------
describe("reset isolation", () => {
  const reset = (db, base) => serialized(async (state) => { state.base = base; state.journal = []; }, db);

  test("reset replaces base and clears the journal", async () => {
    const db = memoryStore(free({ base: "OLD", journal: [event("a", 100), event("b", 50)] }));
    await reset(db, "NEW");
    assert.equal(db.peek().base, "NEW");
    assert.deepEqual(db.peek().journal, []);
    assert.ok(!db.peek().owner);
  });

  test("nothing journaled before a reset is visible after it", async () => {
    const db = memoryStore(free({ base: "OLD" }));
    await serialized(async (state) => { state.journal.push(event("pre-reset")); }, db);
    await reset(db, "NEW");
    await serialized(async (state) => {
      assert.equal(state.base, "NEW");
      assert.deepEqual(state.journal, []);
      state.journal.push(event("post-reset"));
    }, db);
    assert.deepEqual(db.peek().journal.map((e) => e.id), ["post-reset"]);
  });

  test("an operation queued behind a reset runs against the new base, not its earlier read", async () => {
    const db = memoryStore(free({ base: "OLD", journal: [event("stale", 100)] }));
    let seen;
    const first = serialized(async (state) => {
      await sleep(60); // hold the lock so the operation below queues on the old record
      state.base = "NEW";
      state.journal = [];
    }, db);
    await sleep(10);
    const queued = serialized(async (state) => { seen = structuredClone(state); }, db);
    await within(Promise.all([first, queued]), 5000, "reset then queued operation");
    assert.equal(seen.base, "NEW");
    assert.deepEqual(seen.journal, []);
  });

  test("an in-flight operation that loses its lease to a reset cannot resurrect the old journal", async () => {
    const db = memoryStore(free({ base: "OLD" }));
    await serialized(async (state) => {
      state.journal.push(event("old-world"));
      db.force(KEY, free({ base: "NEW" })); // a reset completed on another instance after our lease expired
    }, db).catch(() => {});
    assert.equal(db.peek().base, "NEW");
    assert.deepEqual(db.peek().journal, []);
  });

  test("reset touches only the control key", async () => {
    const db = memoryStore(free({ base: "OLD" }));
    db.force("trace-v3/1", [{ any: "thing" }]);
    const before = db.etag("trace-v3/1");
    await reset(db, "NEW");
    assert.deepEqual(db.keys().sort(), [KEY, "trace-v3/1"]);
    assert.equal(db.etag("trace-v3/1"), before);
    assert.ok(db.writes.every((w) => w.key === KEY));
  });

  test("the state object handed to fn is private to that call", async () => {
    const db = memoryStore(free({ base: "B" }));
    let leaked;
    await serialized(async (state) => { leaked = state; }, db);
    leaked.base = "MUTATED-LATER";
    leaked.journal.push(event("late"));
    await serialized(async (state) => {
      assert.equal(state.base, "B");
      assert.deepEqual(state.journal, []);
    }, db);
  });
});
