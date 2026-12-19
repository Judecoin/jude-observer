import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as formatters from "../app/explorer/formatters.ts";

const requireNative = createRequire(import.meta.url);
const source = await readFile(new URL("../app/explorer/components/network-health.tsx", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

function load(sample, environment = {}) {
  const testModule = { exports: {} };
  vm.runInNewContext(js, {
    ...environment, module: testModule, exports: testModule.exports,
    require(name) {
      if (name === "../formatters") return formatters;
      if (name === "react") return { useState: initial => [initial === false ? false : sample, environment.commit], useEffect: environment.effect ?? (() => {}) };
      return requireNative(name);
    },
  });
  return testModule.exports;
}

const end = 1_800_000_000;
const now = end * 1_000;
const topHash = "a".repeat(64);
const sample = {
  fetchedAt: new Date(now).toISOString(), height: 900000, topHash,
  sync: { state: "matched", total: 3, matched: 3, responding: 3 },
  window: { start: end - 86400, end, blocks: 481, transactions: 0, averageBlockSeconds: 179.95 },
  supply: { height: 899999, coinbase: 40_000_000_000_000_000 },
  checkpoint: { height: 899996, hash: "c".repeat(64), signatures: 11 }, immutableHeight: 899992,
};
const props = {
  network: { height: sample.height, synced: true, topHash }, connection: "live",
  serviceNodes: { topHash, totalContributed: 14_160_000_000_000_000 }, serviceNodeHeight: sample.height, displayNow: now, openBlock() {},
};
function panel(data = sample, overrides = {}) {
  return renderToStaticMarkup(React.createElement(load(data).NetworkHealth, { ...props, ...overrides }));
}

test("the health panel distinguishes a verified zero from insufficient data", () => {
  const html = panel();
  assert.match(html, /3\/3 nodes agree/);
  assert.match(html, /24h transactions<\/dt><dd translate="no">0<\/dd>/);
  assert.match(html, /14,160,000/);
  assert.match(html, /35\.40%/);
  assert.match(html, /11 reported signatures/);
  const sparse = panel({ ...sample, checkpoint: null, window: null, supply: null });
  assert.match(sparse, /Immutable height/);
  assert.match(sparse, /#899,992/);
  assert.doesNotMatch(sparse, /reported signatures|Latest checkpoint|35\.40%/);
  assert.match(sparse, /24h transactions<\/dt><dd translate="no">—<\/dd>/);
});

test("the health indicators have one label and value, with supporting details collapsed", () => {
  const html = panel(sample, { network: { ...props.network, hardFork: 17, blockSizeLimit: 600000 } });
  assert.match(html, /aria-controls="health-details"[^>]+aria-expanded="false"/);
  assert.match(html, /id="health-details" hidden=""/);
  assert.match(html, /Block weight limit 585\.9 KiB/);
  assert.match(html, /v17/);
  assert.match(html, /VIEW POS HISTORY →/);
  const metrics = html.slice(html.indexOf('<dl class="health-metrics"'));
  assert.equal((metrics.match(/<dt>/g) || []).length, 5);
  assert.equal((metrics.match(/<dd /g) || []).length, 5);
  assert.doesNotMatch(metrics, /<small|signatures|rewards|UTC|\bNaN\b/);
});

test("an ambiguous or expired health sample cannot claim agreement or certify a staking ratio", () => {
  for (const html of [
    panel(null), panel({ ...sample, topHash: "e".repeat(64) }), panel(sample, { displayNow: now + 91000 }),
    panel(sample, { connection: "offline" }), panel({ ...sample, sync: { ...sample.sync, state: "conflict" } }),
    panel({ ...sample, sync: { ...sample.sync, matched: 2 } }), panel({ ...sample, height: 900040 }),
  ]) assert.doesNotMatch(html, /nodes agree|reported signatures|35\.40%|NaN|Infinity/);
  assert.match(panel({ ...sample, topHash: "e".repeat(64) }), /Conflicting blocks/);
  assert.doesNotMatch(panel(sample, { serviceNodeHeight: sample.height - 1 }), /35\.40%|14,160,000/);
  assert.doesNotMatch(panel(sample, { serviceNodes: { ...props.serviceNodes, topHash: "b".repeat(64) } }), /35\.40%|14,160,000/);
});

test("invalid fields never substitute for a complete day or a distinct checkpoint", () => {
  const { readHealthSample } = load(sample);
  const result = readHealthSample({
    ...sample, window: { ...sample.window, start: end - 86399 }, checkpoint: { ...sample.checkpoint, height: sample.height + 1 },
    immutableHeight: -1, supply: { ...sample.supply, height: sample.height - 6 },
  }, now);
  for (const key of ["average", "transactions", "checkpoint", "immutable", "supply"]) assert.equal(result[key], null);
  assert.equal(readHealthSample({ ...sample, window: { ...sample.window, averageBlockSeconds: Infinity } }, now).average, null);
});

test("pending unlock total requires every row, distinct keys and exact atomic amounts", () => {
  const { pendingUnlockValue } = load(null);
  const a = { publicKey: topHash, contributed: 23_600_000_000_000 };
  const b = { ...a, publicKey: "b".repeat(64) };
  assert.equal(pendingUnlockValue({ exiting: 0, unlockingNodes: [] }), 0);
  assert.equal(pendingUnlockValue({ exiting: 2, unlockingNodes: [a, b] }), 47_200_000_000_000);
  for (const rows of [[a], [a, a], [a, { ...b, contributed: 1.5 }], [a, { ...b, contributed: Number.MAX_SAFE_INTEGER }]]) {
    assert.equal(pendingUnlockValue({ exiting: 2, unlockingNodes: rows }), null);
  }
});

test("health refresh cancels hidden requests, resumes once and drops late responses after unmount", async () => {
  let dispose, resume;
  const calls = [], commits = [], timers = new Set();
  const document = {
    hidden: false,
    addEventListener(name, fn) { assert.equal(name, "visibilitychange"); resume = fn; },
    removeEventListener(name, fn) { assert.equal(name, "visibilitychange"); assert.equal(fn, resume); resume = null; },
  };
  const { NetworkHealth } = load(null, {
    AbortController, document, commit(value) { commits.push(value); }, effect(fn) { dispose = fn(); },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    fetch(url, options) {
      assert.equal(url, "/api/network-stats");
      return new Promise((resolve) => calls.push({ signal: options.signal, resolve }));
    },
  });
  NetworkHealth(props);
  assert.equal(calls.length, 1);
  document.hidden = true;
  await resume();
  assert.ok(calls[0].signal.aborted);
  document.hidden = false;
  const refreshed = resume();
  calls[1].resolve(Response.json(sample));
  await refreshed;
  assert.equal(commits.length, 1);
  assert.equal(timers.size, 2);
  dispose();
  calls[0].resolve(Response.json(sample));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(commits.length, 1);
  assert.equal(resume, null);
  assert.equal(timers.size, 0);
});
