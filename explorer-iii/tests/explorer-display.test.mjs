import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { readProductionSource } from "./helpers/production-source.mjs";

const source = await readProductionSource(new URL("../app/page.tsx", import.meta.url));
const testModule = { exports: {} };
const compiled = ts.transpileModule(`${source}\nexport { ExplorerView, feeJude, jude, atomicJude, bytes };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
vm.runInNewContext(compiled, {
  module: testModule, exports: testModule.exports, require: createRequire(import.meta.url), console,
});
const { ExplorerView, feeJude, jude, atomicJude, bytes } = testModule.exports;
const key = "a".repeat(64);
const network = {
  height: 100, targetSeconds: 180, targetVerified: true,
  latestBlockTimestamp: 1_800_000_000, synced: true, difficulty: 1_000, hashrate: 10,
  hardFork: 16, protocol: "3", blockSizeMedian: 100, blockSizeLimit: 200,
};

function render(overrides = {}) {
  const node = { publicKey: key, registeredAt: 80, unlockedAt: 110, contributions: 1, unlockHeightVerified: true };
  return renderToStaticMarkup(React.createElement(ExplorerView, {
    particles: [], statisticsOnly: true, serviceNodesOnly: false,
    query: "", serviceNodeQuery: "", connection: "live", liveNetwork: network,
    serviceNodes: { total: 0, active: 0, funded: 0, exiting: 0, decommissioned: 0,
      totalContributed: 0, stakingRequirement: 23_600_000_000_000,
      unlockingNodes: [], decommissionedNodes: [], nodes: [] },
    blocks: [], transactions: [], homepageServiceNodes: [], awaitingServiceNodeRows: [],
    filteredServiceNodes: [], paginatedServiceNodes: [], serviceNodeHeight: 100,
    paginatedUnlockingNodes: [], unlockingNodePage: 0, unlockingNodeLastPage: 0, unlockingNodePageSize: 50,
    deregisteredNodes: [node], paginatedDeregisteredNodes: [node], deregisteredTotal: 1,
    deregisteredSourceHeight: 100, deregisteredStatus: "live", deregisteredNodePage: 0, deregisteredNodeLastPage: 0,
    deregisteredNodePageSize: 50, lifecycleView: "deregistered",
    activeEnd: 0, awaitingEnd: 0, offlineEnd: 0, statusTotal: 1, currentServiceNodeTotal: 0,
    activeServiceNodes: 0, unlockingServiceNodes: 0, awaitingServiceNodes: 0,
    decommissionedServiceNodes: 0, lockedDeregisteredServiceNodeTotal: 1,
    stakingRatio: null, stakingRatioWidth: 0, minedSupply: null,
    ...overrides,
  }));
}

test("the deregistration ledger renders a visible remaining duration and UTC date", () => {
  const html = render();
  assert.match(html, /EST\. TIME LEFT/);
  assert.match(html, /EST\. UNLOCK \(UTC\)/);
  assert.match(html, /30 min/);
  assert.match(html, /10 blocks/);
  assert.match(html, /2027-01-15 08:30:00 UTC/);
  assert.doesNotMatch(html, /Invalid Date|NaN/);
});

test("the ledger labels archival schedules without presenting a current expiry", () => {
  const node = { publicKey: key, registeredAt: 80, unlockedAt: 110, contributions: 1, unlockHeightVerified: false };
  const html = render({ paginatedDeregisteredNodes: [node] });
  assert.match(html, /HISTORICAL SCHEDULE/);
  assert.match(html, /No current estimate/);
  assert.doesNotMatch(html, /2027-01-15 08:30:00 UTC/);
});


test("statistics distinguish unavailable snapshots from verified zero counts", () => {
  const unknown = render({ liveNetwork: null, serviceNodes: null, transactionPool: null, minedSupply: null });
  assert.doesNotMatch(unknown, /Awaiting a verified snapshot|Awaiting a verified ratio|Awaiting verified supply/);
  assert.doesNotMatch(unknown, />v0<|>0 B<|initial values are 0|>0\.00%<|>0\.00 kH\/s</);
  const verifiedZero = render({ transactionPool: { available: true, count: 0 }, minedSupply: 0, stakingRatio: 0 });
  assert.match(verifiedZero, /PENDING TRANSACTIONS<\/small><strong[^>]*>0<\/strong>/);
  assert.match(verifiedZero, /CURRENT SERVICE NODES<\/small><strong[^>]*>0<\/strong>/);
  assert.match(verifiedZero, /STAKING RATIO<\/small><strong[^>]*>0\.00%<\/strong>/);
});

test("recent block activity distinguishes missing height from genesis block zero", () => {
  for (const snapshot of [null, { blocks: [] }]) {
    const html = render({ snapshot });
    assert.match(html, /LATEST · —/);
    assert.doesNotMatch(html, /LATEST · 0/);
  }
  const html = render({ snapshot: { blocks: [{ height: 0, timestamp: 1_800_000_000, txs: 0, size: 100 }] } });
  assert.match(html, /LATEST · 0/);
  assert.match(html, /aria-label="Open block 0"/);
});

test("a requested detail keeps progress and cancel without technical loading prose", () => {
  const html = render({ detailPending: { kind: "transaction", title: "Transaction Details", message: "Reading public transaction metadata from the Judecoin mainnet." } });
  assert.match(html, /detail-request-mark transaction/);
  assert.match(html, /Transaction Details/);
  assert.match(html, /aria-label="Cancel detail request"/);
  assert.doesNotMatch(html, /LIVE MAINNET QUERY|Reading public transaction metadata/);
});


test("mainnet amount fixtures and eight-place fees retain their established public units", () => {
  assert.equal(jude(23600000000000), "23,600");
  assert.equal(atomicJude(8960000000), "8.96");
  assert.equal(feeJude(596790), "0.00059679");
  assert.equal(feeJude(1000), "0.00000100");
  assert.equal(feeJude(0), "0.00000000");
  assert.equal(bytes(1024), "1.0 KiB");
  assert.equal(bytes(null), "Not reported");
});


test("pending deregistration observations show neither historical 51 nor fabricated zero totals", () => {
  const html = render({ deregisteredTotal: null, deregisteredSourceHeight: null,
    deregisteredStatus: "loading", deregisteredNodes: [], paginatedDeregisteredNodes: [],
    lockedDeregisteredServiceNodeTotal: 0, statusTotal: 7,
  });
  assert.doesNotMatch(html, /Awaiting current deregistration records|Synchronizing deregistration records|Updating saved observation|class="lifecycle-empty"/);
  assert.match(html, /DEREGISTRATION RECORDS<\/small><button[^>]*>—<\/button>/);
  assert.match(html, /Deregistered · Stake locked<\/dt><dd[^>]*>—<\/dd>/);
  assert.match(html, /class="pie-core"><strong[^>]*>—<\/strong>/);
  assert.doesNotMatch(html, /conic-gradient|>51<|Verified at block/);
});

test("deregistration refresh states keep verified rows without public status messages", () => {
  for (const deregisteredStatus of ["loading", "syncing", "retrying", "live"]) {
    const html = render({ deregisteredStatus, deregisteredObservedAt: "2026-11-19T12:00:00.000Z" });
    assert.doesNotMatch(html, /Update delayed|Retrying automatically|Last verified at block|Verified at block|Refreshes every|Synchronizing deregistration records|Updating saved observation|Last successful observation|class="lifecycle-empty"/);
    assert.match(html, /DEREGISTRATION RECORDS<\/small><button[^>]*>1<\/button>/);
    assert.match(html, /30 min/);
  }
});
