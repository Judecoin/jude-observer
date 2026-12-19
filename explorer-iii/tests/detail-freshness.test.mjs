import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

async function loadModule(path, dependencies = {}, globals = {}) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const testModule = { exports: {} };
  vm.runInNewContext(code, {
    module: testModule, exports: testModule.exports, AbortController, Error, console,
    require(name) { assert.ok(name in dependencies, `Unexpected module: ${name}`); return dependencies[name]; },
    ...globals,
  });
  return testModule.exports;
}

const formatters = await loadModule("../app/explorer/formatters.ts");
const hash = "a".repeat(64);
const network = { height: 100, topHash: "e".repeat(64), targetSeconds: 180, targetVerified: true, latestBlockTimestamp: 1_800_000_000, synced: true };
const fields = (detail) => Object.fromEntries((detail?.sections ?? []).flatMap((section) => section.rows).map((row) => [row.label, row.value]));
const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

function transaction(overrides = {}) {
  return { hash, blockHeight: 99, confirmations: 2, inPool: false, timestamp: 1_800_000_000,
    tipHeight: network.height, tipHash: network.topHash, blockHash: "b".repeat(64),
    version: 2, transactionType: 0, txType: "transfer", size: 200, fee: 1_000,
    ringCtType: 5, inputs: [], outputs: [], raw: {}, ...overrides };
}

function block(overrides = {}) {
  return { height: 99, hash: "b".repeat(64), confirmations: 2, orphan: false,
    tipHeight: network.height, tipHash: network.topHash,
    timestamp: 1_800_000_000, transactions: 0, size: 400, difficulty: 100,
    majorVersion: 17, minorVersion: 17, reward: 8_960_000_000, transactionHashes: [],
    minerTransaction: { hash: "c".repeat(64), version: 2, size: 100, ringCtType: 0, unlockHeight: 0, outputs: [], raw: {} },
    ...overrides };
}

async function createHarness(fetchRecord) {
  const state = [], effectState = [], timers = new Map(), listeners = new Map(), history = [], calls = [];
  let cursor = 0, effectCursor = 0, effects = [], timerId = 0, frameId = 0, scrolls = 0, focuses = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
      return [state[index], (next) => { state[index] = typeof next === "function" ? next(state[index]) : next; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = { current: initial };
      return state[index];
    },
    useMemo(callback) { return callback(); },
    useEffect(callback, dependencies) {
      const index = effectCursor++;
      const previous = effectState[index];
      if (!previous || dependencies === undefined || dependencies.some((value, dependency) => !Object.is(value, previous.dependencies[dependency]))) {
        effects.push(() => {
          previous?.cleanup?.();
          effectState[index] = { dependencies, cleanup: callback() };
        });
      }
    },
  };
  const schedule = (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; };
  const cancel = (id) => { timers.delete(id); };
  const document = {
    hidden: false,
    addEventListener(type, callback) { const handlers = listeners.get(type) ?? new Set(); handlers.add(callback); listeners.set(type, handlers); },
    removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
  };
  const window = { location: { hash: "" }, history: { state: null,
    pushState(_state, _title, value) { history.push(["push", value]); window.location.hash = value; },
    replaceState(_state, _title, value) { history.push(["replace", value]); window.location.hash = value; },
  }, addEventListener() {}, removeEventListener() {},
  requestAnimationFrame(callback) { callback(); return ++frameId; }, cancelAnimationFrame() {} };
  const { useDetails } = await loadModule("../app/explorer/hooks/use-details.tsx", {
    react: hooks,
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    "../formatters": formatters,
    "../components/shared": { TxTypeBadge() {}, IdentifierCell() {} },
    "../service-node-detail": { createServiceNodeDetail() { throw new Error("Unexpected Service Node lookup"); } },
    "../detail-search": {},
  }, { window, document, setTimeout: schedule, clearTimeout: cancel,
    fetch: async (url, options) => { calls.push({ url, signal: options.signal }); return fetchRecord(url, options); },
  });
  return {
    calls, history, timers, document, get scrolls() { return scrolls; }, get focuses() { return focuses; },
    Render(liveNetwork = network) {
      cursor = 0; effectCursor = 0; effects = [];
      const view = useDetails({ liveNetwork, serviceNodeHeight: 0, query: "", setMessage() {}, setSearchLoading() {} });
      view.detailBackdropRef.current = { scrollTo() { scrolls++; }, querySelector() { return { focus() { focuses++; } }; } };
      return view;
    },
    commit() { for (const effect of effects) effect(); effects = []; },
    async refresh() {
      const entry = [...timers.entries()].find(([, timer]) => timer.delay === 10_000);
      assert.ok(entry, "Missing detail refresh timer");
      timers.delete(entry[0]); entry[1].callback(); await settle();
    },
    async visibility(hidden) { document.hidden = hidden; for (const handler of [...(listeners.get("visibilitychange") ?? [])]) handler(); await settle(); },
    cleanup() { for (const effect of effectState) effect?.cleanup?.(); },
    listenerCount() { return listeners.get("visibilitychange")?.size ?? 0; },
  };
}

test("confirmed records advance only after verifying their inclusion at the new tip", async () => {
  for (const kind of ["block", "transaction"]) {
    const make = kind === "block" ? block : transaction;
    let record = make();
    const harness = await createHarness(async () => Response.json(record));
    try {
      let view = harness.Render(); harness.commit();
      await (kind === "block" ? view.openBlock(99) : view.openTransaction(hash));
      view = harness.Render(); harness.commit();
      assert.equal(fields(view.detail).CONFIRMATIONS, "2");
      const before = { key: view.detailRenderKey, history: harness.history.length, scrolls: harness.scrolls, focuses: harness.focuses };
      const advanced = { ...network, height: 105, topHash: "f".repeat(64) };
      record = make({ confirmations: 7, tipHeight: 105, tipHash: advanced.topHash });
      view = harness.Render(advanced); harness.commit();
      assert.equal(fields(view.detail).CONFIRMATIONS, "—");
      assert.equal(fields(view.detail)[kind === "block" ? "CHAIN STATUS" : "STATUS"], "Verifying");
      assert.equal(view.detailPending, null);
      await settle();
      view = harness.Render(advanced); harness.commit();
      assert.equal(fields(view.detail).CONFIRMATIONS, "7");
      assert.deepEqual({ key: view.detailRenderKey, history: harness.history.length, scrolls: harness.scrolls, focuses: harness.focuses }, before);
      assert.equal(harness.calls.length, 2);
      assert.equal(harness.timers.size, 0);
      assert.equal(harness.listenerCount(), 0);
      assert.equal(fields(harness.Render(null).detail).CONFIRMATIONS, "—");
      assert.equal(fields(harness.Render({ ...advanced, synced: false }).detail).CONFIRMATIONS, "—");
    } finally { harness.cleanup(); }
  }
});

test("a same-height reorganization preserves the selected block and marks a displaced block as orphaned", async () => {
  let record = block();
  const original = record.hash;
  const harness = await createHarness(async () => Response.json(record));
  try {
    let view = harness.Render(); harness.commit();
    await view.openBlock(original);
    view = harness.Render(); harness.commit();
    const tip = { ...network, topHash: "f".repeat(64) };
    record = block({ hash: "7".repeat(64), tipHash: tip.topHash });
    view = harness.Render(tip); harness.commit();
    assert.equal(fields(view.detail).CONFIRMATIONS, "—");
    await settle();
    view = harness.Render(tip); harness.commit();
    assert.equal(harness.calls[1].url, "/api/block?id=99");
    assert.equal(fields(view.detail)["BLOCK HASH"], original);
    assert.equal(fields(view.detail)["CHAIN STATUS"], "Orphaned");
    assert.equal(fields(view.detail).CONFIRMATIONS, "0");
    assert.equal(harness.history.length, 1);
    assert.equal(harness.timers.size, 0);
    record = block();
    harness.Render(); harness.commit();
    await settle();
    view = harness.Render(); harness.commit();
    assert.equal(fields(view.detail)["CHAIN STATUS"], "Main chain");
    assert.equal(fields(view.detail).CONFIRMATIONS, "2");
  } finally { harness.cleanup(); }
});

test("a rollback can reduce confirmations, return a transaction to the pool and confirm it in another block", async () => {
  let record = transaction();
  const harness = await createHarness(async () => Response.json(record));
  try {
    let view = harness.Render(); harness.commit();
    await view.openTransaction(hash);
    view = harness.Render(); harness.commit();
    const lower = { ...network, height: 99, topHash: record.blockHash };
    record = transaction({ tipHeight: 99, tipHash: lower.topHash, confirmations: 1 });
    view = harness.Render(lower); harness.commit();
    assert.equal(fields(view.detail).CONFIRMATIONS, "—");
    await settle();
    view = harness.Render(lower); harness.commit();
    assert.equal(fields(view.detail).CONFIRMATIONS, "1");
    const replacement = { ...lower, topHash: "d".repeat(64) };
    record = transaction({ inPool: true, blockHeight: null, tipHeight: undefined, tipHash: undefined, confirmations: 0 });
    view = harness.Render(replacement); harness.commit();
    assert.equal(fields(view.detail)["BLOCK HEIGHT"], "—");
    await settle();
    view = harness.Render(replacement); harness.commit();
    assert.equal(fields(view.detail).STATUS, "Transaction Pool");
    assert.equal(fields(view.detail).CONFIRMATIONS, "0");
    assert.equal(fields(view.detail)["BLOCK HEIGHT"], "Pending");
    record = transaction({ tipHeight: 99, tipHash: replacement.topHash, blockHash: "8".repeat(64), blockHeight: 98 });
    await harness.refresh();
    view = harness.Render(replacement); harness.commit();
    assert.equal(fields(view.detail).STATUS, "Confirmed");
    assert.equal(fields(view.detail)["BLOCK HEIGHT"], "98");
    assert.equal(fields(view.detail).CONFIRMATIONS, "2");
    assert.equal(harness.history.length, 1);
    assert.equal(harness.timers.size, 0);
  } finally { harness.cleanup(); }
});

test("a stale response or failed recheck cannot extend confirmations, and retries are bounded per tip", async () => {
  let record = transaction();
  const harness = await createHarness(async () => record ? Response.json(record) : Response.json({}, { status: 502 }));
  try {
    let view = harness.Render(); harness.commit();
    await view.openTransaction(hash);
    harness.Render(); harness.commit();
    const newTip = { ...network, topHash: "d".repeat(64) };
    harness.document.hidden = true;
    harness.Render(newTip); harness.commit();
    assert.equal(harness.calls.length, 1);
    await harness.visibility(false);
    view = harness.Render(newTip); harness.commit();
    assert.equal(fields(view.detail).STATUS, "Verification unavailable");
    assert.equal(fields(view.detail).CONFIRMATIONS, "—");
    assert.equal(fields(view.detail)["TRANSACTION HASH"], hash);
    record = null;
    await harness.refresh();
    view = harness.Render(newTip); harness.commit();
    assert.equal(fields(view.detail).STATUS, "Verification unavailable");
    record = transaction({ tipHash: newTip.topHash, hash: "1".repeat(64) });
    await harness.refresh();
    view = harness.Render(newTip); harness.commit();
    assert.equal(fields(view.detail)["TRANSACTION HASH"], hash);
    assert.equal(fields(view.detail).CONFIRMATIONS, "—");
    assert.equal(harness.calls.length, 4);
    assert.equal(harness.timers.size, 0);
    await harness.visibility(false);
    assert.equal(harness.calls.length, 4);
    record = transaction();
    harness.Render(); harness.commit();
    await settle();
    view = harness.Render(); harness.commit();
    assert.equal(fields(view.detail).STATUS, "Confirmed");
    assert.equal(fields(view.detail).CONFIRMATIONS, "2");
  } finally { harness.cleanup(); }
});

test("a recheck cannot overwrite a later tip after the earlier response body finally arrives", async () => {
  const delayed = deferred();
  const earlier = { ...network, height: 101, topHash: "1".repeat(64) };
  const newer = { ...network, height: 102, topHash: "2".repeat(64) };
  const harness = await createHarness(async () => {
    if (harness.calls.length === 2) return { ok: true, json: () => delayed.promise };
    return Response.json(harness.calls.length === 1 ? transaction() : transaction({ tipHeight: 102, tipHash: newer.topHash, confirmations: 4 }));
  });
  try {
    let view = harness.Render(); harness.commit();
    await view.openTransaction(hash);
    harness.Render(); harness.commit();
    harness.Render(earlier); harness.commit();
    await settle();
    harness.Render(newer); harness.commit();
    await settle();
    view = harness.Render(newer); harness.commit();
    assert.equal(harness.calls[1].signal.aborted, true);
    assert.equal(fields(view.detail).CONFIRMATIONS, "4");
    delayed.resolve(transaction({ inPool: true, blockHeight: null, confirmations: 0 }));
    await settle();
    view = harness.Render(newer); harness.commit();
    assert.equal(fields(view.detail).STATUS, "Confirmed");
    assert.equal(fields(view.detail).CONFIRMATIONS, "4");
    assert.equal(harness.calls.length, 3);
    assert.equal(harness.timers.size, 0);
  } finally { harness.cleanup(); }
});

test("orphaned block counts stay unchanged and pending transactions never gain confirmations from chain height", async () => {
  for (const [kind, record, expected] of [
    ["block", block({ orphan: true, confirmations: 0 }), "0"],
    ["transaction", transaction({ inPool: true, blockHeight: null, confirmations: 22 }), "0"],
  ]) {
    const harness = await createHarness(async () => Response.json(record));
    try {
      let view = harness.Render(); harness.commit();
      await (kind === "block" ? view.openBlock(99) : view.openTransaction(hash));
      view = harness.Render({ ...network, height: 120 }); harness.commit();
      assert.equal(fields(view.detail).CONFIRMATIONS, expected);
      assert.equal(kind === "block" ? fields(view.detail)["CHAIN STATUS"] : fields(view.detail).STATUS,
        kind === "block" ? "Orphaned" : "Transaction Pool");
    } finally { harness.cleanup(); }
  }
});

test("a pending transaction confirms silently without adding history or resetting scroll and focus", async () => {
  let record = transaction({ inPool: true, blockHeight: null, confirmations: 0, timestamp: 0 });
  const harness = await createHarness(async () => Response.json(record));
  try {
    let view = harness.Render(); harness.commit();
    await view.openTransaction(hash);
    view = harness.Render(); harness.commit();
    const before = { key: view.detailRenderKey, history: harness.history.length, scrolls: harness.scrolls, focuses: harness.focuses };
    assert.equal(fields(view.detail).CONFIRMATIONS, "0");
    record = transaction({ blockHeight: 100, confirmations: 1 });
    await harness.refresh();
    view = harness.Render(); harness.commit();
    assert.equal(fields(view.detail).STATUS, "Confirmed");
    assert.equal(fields(view.detail)["BLOCK HEIGHT"], "100");
    assert.equal(fields(view.detail).CONFIRMATIONS, "1");
    assert.equal(view.detailPending, null);
    assert.deepEqual({ key: view.detailRenderKey, history: harness.history.length, scrolls: harness.scrolls, focuses: harness.focuses }, before);
    assert.equal(harness.calls.length, 2);
    assert.equal(harness.timers.size, 0);
    assert.equal(harness.listenerCount(), 0);
  } finally { harness.cleanup(); }
});

test("closing or changing the detail prevents a late pending-transaction refresh from replacing it", async () => {
  for (const action of ["close", "change"]) {
    const pending = deferred();
    let refreshSignal;
    const harness = await createHarness(async (url, options) => {
      if (url.startsWith("/api/block")) return Response.json(block());
      if (!refreshSignal && harness.calls.length > 1) {
        refreshSignal = options.signal;
        return { ok: true, json: () => pending.promise };
      }
      return Response.json(transaction({ inPool: true, blockHeight: null, confirmations: 0 }));
    });
    try {
      let view = harness.Render(); harness.commit();
      await view.openTransaction(hash);
      view = harness.Render(); harness.commit();
      await harness.refresh();
      assert.ok(refreshSignal);
      if (action === "close") view.closeDetail();
      else await view.openBlock(99);
      view = harness.Render(); harness.commit();
      const expectedKey = view.detailRenderKey;
      assert.equal(refreshSignal.aborted, true);
      pending.resolve(transaction({ blockHeight: 100, confirmations: 1 }));
      await settle();
      view = harness.Render(); harness.commit();
      assert.equal(action === "close" ? view.detail : view.detail.kind, action === "close" ? null : "block");
      assert.equal(view.detailRenderKey, expectedKey);
      assert.equal(view.detailPending, null);
      assert.equal(harness.timers.size, 0);
    } finally { harness.cleanup(); }
  }
});

test("pending refresh pauses while hidden, resumes on return and preserves the last record after a transient failure", async () => {
  let fail = false;
  const harness = await createHarness(async () => {
    if (fail) throw new Error("Temporary upstream failure");
    return Response.json(transaction({ inPool: true, blockHeight: null, confirmations: 0 }));
  });
  try {
    let view = harness.Render(); harness.commit();
    await view.openTransaction(hash);
    view = harness.Render(); harness.commit();
    const key = view.detailRenderKey;
    harness.document.hidden = true;
    await harness.refresh();
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.timers.size, 0);
    fail = true;
    await harness.visibility(false);
    view = harness.Render(); harness.commit();
    assert.equal(harness.calls.length, 2);
    assert.equal(fields(view.detail).STATUS, "Transaction Pool");
    assert.equal(fields(view.detail).CONFIRMATIONS, "0");
    assert.equal(view.detailRenderKey, key);
    assert.equal(view.detailPending, null);
    assert.equal([...harness.timers.values()].filter((timer) => timer.delay === 10_000).length, 1);
  } finally { harness.cleanup(); }
  assert.equal(harness.timers.size, 0);
  assert.equal(harness.listenerCount(), 0);
});

test("reopening the same pending transaction restarts refresh for the new foreground request", async () => {
  const harness = await createHarness(async () => Response.json(transaction({ inPool: true, blockHeight: null, confirmations: 0 })));
  try {
    let view = harness.Render(); harness.commit();
    await view.openTransaction(hash);
    view = harness.Render(); harness.commit();
    await view.openTransaction(hash);
    view = harness.Render(); harness.commit();
    assert.equal(harness.calls.length, 2);
    const key = view.detailRenderKey;
    await harness.refresh();
    view = harness.Render(); harness.commit();
    assert.equal(harness.calls.length, 3);
    assert.equal(view.detailRenderKey, key);
    assert.equal(fields(view.detail).STATUS, "Transaction Pool");
  } finally { harness.cleanup(); }
});
