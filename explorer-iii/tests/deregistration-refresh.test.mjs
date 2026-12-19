import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const compile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const modelModule = { exports: {} };
vm.runInNewContext(compile(await readFile(new URL("../app/explorer/deregistration-model.ts", import.meta.url), "utf8")), {
  module: modelModule, exports: modelModule.exports,
});
const model = modelModule.exports;
const hook = compile(await readFile(new URL("../app/explorer/hooks/use-deregistration-refresh.ts", import.meta.url), "utf8"));
const settle = () => new Promise((resolve) => setImmediate(resolve));
const snapshot = (sourceHeight = 900_000, indexedThrough = 890_000, total = 2) => ({
  live: true, status: "live", total, sourceHeight, indexedThrough,
  generatedAt: "2026-10-29T12:00:00.000Z", unresolvedKeyImages: 0,
  nodes: Array.from({ length: total }, (_, index) => ({
    publicKey: (index + 1).toString(16).padStart(64, "0"),
    registeredAt: 880_000, unlockedAt: 950_000, contributions: 1, unlockHeightVerified: true,
  })),
});

function harness(initial = null, knownChainHeight = 0, storage = new Map(), hidden = false) {
  let current = initial;
  let status = "loading";
  let now = 0;
  let sequence = 0;
  let cleanup;
  const timers = new Map();
  const requests = [];
  const listeners = new Map();
  const document = { hidden, addEventListener(name, callback) { listeners.set(name, callback); }, removeEventListener(name) { listeners.delete(name); } };
  const hookModule = { exports: {} };
  vm.runInNewContext(hook, {
    exports: hookModule.exports, module: hookModule, AbortController, document,
    require(name) {
      if (name === "react") return { useEffect(callback) { cleanup = callback(); } };
      if (name === "../deregistration-model") return model;
      if (name === "../constants") return { TRANSACTION_POOL_REFRESH_DELAY_MS: 5_000, HIDDEN_TAB_REFRESH_DELAY_MS: 30_000 };
      throw new Error(name);
    },
    window: {
      localStorage: { getItem(key) { return storage.get(key) ?? null; }, setItem(key, value) { storage.set(key, value); } },
      setTimeout(callback, delay) { const id = ++sequence; timers.set(id, { callback, due: now + delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
    fetch(endpoint, options) {
      const request = { endpoint, signal: options.signal };
      requests.push(request);
      return new Promise((resolve, reject) => {
        request.resolve = (data, ok = true) => resolve({ ok, json: async () => data });
        options.signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
      });
    },
  });
  hookModule.exports.useDeregistrationRefresh({ statisticsOnly: true, knownChainHeight,
    setDeregisteredSnapshot(update) { current = update(current); },
    setDeregisteredStatus(value) { status = value; },
  });
  return {
    requests, timers, listeners,
    async setHidden(value) { document.hidden = value; listeners.get("visibilitychange")?.(); await settle(); },
    get current() { return current; }, get status() { return status; },
    async resolve(index, value, ok = true) { requests[index].resolve(value, ok); await settle(); },
    async tick(delay) {
      const end = now + delay;
      while (true) {
        const pending = [...timers.entries()].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
        if (!pending) break;
        const [id, timer] = pending;
        now = timer.due; timers.delete(id); timer.callback(); await settle();
      }
      now = end;
    },
    async cleanup() { cleanup(); await settle(); },
  };
}

test("live blacklist observation height controls ordering independently of stake scan progress", () => {
  const old = snapshot(900_000, 895_000);
  const fresh = snapshot(900_001, 890_000, 3);
  assert.equal(model.newerDeregistrationSnapshot(old, fresh), fresh);
  assert.equal(model.newerDeregistrationSnapshot(fresh, { ...old, indexedThrough: 899_999 }), fresh);
});

test("rejects malformed, incomplete, duplicate, and historical counts", () => {
  const valid = snapshot();
  assert.equal(model.isValidDeregistrationSnapshot(valid), true);
  for (const invalid of [{ ...valid, total: 51 }, { ...valid, sourceHeight: null },
    { ...valid, unresolvedKeyImages: 1 }, { ...valid, nodes: [valid.nodes[0], valid.nodes[0]] },
    { ...valid, nodes: valid.nodes.map((node) => ({ ...node, unlockHeightVerified: false })) }]) {
    assert.equal(model.isValidDeregistrationSnapshot(invalid), false);
  }
});

test("polls successful responses even without a new chain-height render", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const first = snapshot();
  await h.resolve(0, first);
  assert.equal(h.current, first); assert.equal(h.status, "live");
  await h.tick(15_000);
  assert.equal(h.requests.length, 2);
  await h.resolve(1, snapshot(900_001, 890_000, 3));
  assert.equal(h.current.total, 3);
});

test("syncing and network errors preserve the last verified rows and retry", async (t) => {
  const first = snapshot();
  const h = harness(first); t.after(() => h.cleanup());
  await h.resolve(0, { status: "syncing", live: false, nodes: [], total: null });
  assert.equal(h.status, "syncing"); assert.equal(h.current, first);
  await h.tick(5_000);
  await h.resolve(1, { status: "unavailable" }, false);
  assert.equal(h.status, "retrying"); assert.equal(h.current, first);
  await h.tick(5_000);
  await h.resolve(2, snapshot(900_002, 890_000, 1));
  assert.equal(h.current.total, 1); assert.equal(h.status, "live");
});

test("a lagging source cannot replace a newer current count", async (t) => {
  const first = snapshot();
  const h = harness(first, 900_001); t.after(() => h.cleanup());
  await h.resolve(0, snapshot(899_999, 899_999, 5));
  assert.equal(h.current, first); assert.equal(h.status, "syncing");
});

test("a stalled read times out and retries; unmount cancels all work", async () => {
  const first = snapshot();
  const h = harness(first);
  await h.tick(45_000);
  assert.equal(h.requests[0].signal.aborted, true);
  assert.equal(h.status, "retrying"); assert.equal(h.current, first);
  await h.tick(5_000);
  assert.equal(h.requests.length, 2);
  await h.cleanup();
  assert.equal(h.requests[1].signal.aborted, true);
  assert.equal(h.timers.size, 0);
  await h.tick(60_000);
  assert.equal(h.requests.length, 2);
});


test("first verified response remains visible while its source catches up", async (t) => {
  const h = harness(null, 900_001); t.after(() => h.cleanup());
  await h.resolve(0, snapshot(900_000));
  assert.equal(h.current.total, 2);
  assert.equal(h.status, "syncing");
});

test("reload restores a saved verified observation while fetching fresh data", async (t) => {
  const storage = new Map();
  const first = { ...snapshot(), generatedAt: new Date().toISOString() };
  const h = harness(null, 0, storage); t.after(() => h.cleanup());
  await h.resolve(0, first);
  const reloaded = harness(null, 0, storage); t.after(() => reloaded.cleanup());
  assert.equal(reloaded.current.total, first.total);
  assert.equal(reloaded.status, "loading");
  assert.equal(reloaded.requests.length, 1);
});

test("invalid saved counts never replace missing live data", async (t) => {
  const storage = new Map([["judecoin:verified-deregistration:v1", JSON.stringify({ ...snapshot(), total: 51 })]]);
  const h = harness(null, 0, storage); t.after(() => h.cleanup());
  assert.equal(h.current, null);
  assert.equal(h.requests.length, 1);
});


test("hidden tabs pause deregistration requests and resume once without clearing records", async () => {
  const initial = snapshot();
  const h = harness(initial, 0, new Map(), true);
  assert.equal(h.requests.length, 0);
  await h.tick(60_000);
  assert.equal(h.requests.length, 0);
  assert.equal(h.current, initial);
  await h.setHidden(false);
  assert.equal(h.requests.length, 1);
  await h.setHidden(false);
  assert.equal(h.requests.length, 1, "Visibility events cannot duplicate an in-flight request");
  await h.resolve(0, snapshot(900_001));
  await h.setHidden(true);
  await h.tick(60_000);
  assert.equal(h.requests.length, 1);
  assert.equal(h.current.sourceHeight, 900_001);
  await h.setHidden(false);
  assert.equal(h.requests.length, 2);
  await h.cleanup();
  assert.equal(h.listeners.size, 0);
  assert.equal(h.timers.size, 0);
  assert.equal(h.requests[1].signal.aborted, true);
});
