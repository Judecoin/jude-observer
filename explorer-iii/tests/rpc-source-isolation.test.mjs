import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const nodes = ["node1.judecoin.pro", "node2.judecoin.pro", "node.judecoin.info"];
const tipHash = (height) => (height + 1).toString(16).padStart(64, "a");
const txHash = "a".repeat(64);
const parsedTx = { type: 0, vin: [{ key: {} }], vout: [{}], rct_signatures: { txnFee: 17 } };

async function harness() {
  let now = 1_800_000_000_000, nextTimer = 0;
  const timers = new Map(), calls = [], cancelled = [];
  const state = { stalled: new Set([nodes[0]]), heights: new Map(nodes.map((node) => [node, 101])),
    infos: new Map(), headers: new Map(), tipResults: new Map(),
    invalidDetails: new Set(), stalledDetails: new Set(), confirmed: new Set(), invalidPools: new Set(), emptyPools: new Set(), invalidServiceNodes: new Set(), invalidQuorums: new Set(), gates: new Map() };
  const context = vm.createContext({ URL, URLSearchParams, Request, Response, Headers, AbortController, console,
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, due: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    async fetch(input, init = {}) {
      const url = new URL(input), body = init.body ? JSON.parse(init.body) : null;
      const method = body?.method ?? url.pathname;
      calls.push({ node: url.hostname, method, signal: init.signal });
      if (state.stalled.has(url.hostname) || (method === "/get_transactions" && state.stalledDetails.has(url.hostname))) return new Promise((_, reject) => {
        const abort = () => { cancelled.push({ node: url.hostname, method }); reject(init.signal.reason); };
        if (init.signal.aborted) abort();
        else init.signal.addEventListener("abort", abort, { once: true });
      });
      await state.gates.get(url.hostname)?.promise;
      const height = state.heights.get(url.hostname);
      if (method === "/get_info") return Response.json({ status: "OK", mainnet: true, nettype: "mainnet", height,
        untrusted: false, synchronized: true, top_block_hash: tipHash(height - 1), target: 180,
        tx_pool_size: state.emptyPools.has(url.hostname) ? 0 : 1, ...state.infos.get(url.hostname) });
      if (method === "get_last_block_header") return Response.json({ result: { status: "OK", untrusted: false,
        block_header: { timestamp: Math.floor(now / 1_000) - 15, height: height - 1, hash: tipHash(height - 1),
          difficulty: 18_000, major_version: 16, orphan_status: false, ...state.headers.get(url.hostname) },
        ...state.tipResults.get(url.hostname) } });
      if (method === "/get_transaction_pool") return Response.json(state.invalidPools.has(url.hostname) || state.emptyPools.has(url.hostname)
        ? { status: "OK" } : { status: "OK", transactions: [{ id_hash: txHash, receive_time: 100, blob_size: 321,
          fee: 17, tx_json: JSON.stringify(parsedTx) }] });
      if (method === "/get_transactions") return Response.json({ status: "OK", txs: state.invalidDetails.has(url.hostname) ? [] : [{ tx_hash: txHash,
        in_pool: !state.confirmed.has(url.hostname), ...(state.confirmed.has(url.hostname) ? { block_height: 100 } : {}), as_json: JSON.stringify(parsedTx) }] });
      if (method === "get_service_nodes") return Response.json({ result: { status: "OK",
        ...(state.invalidServiceNodes.has(url.hostname) ? {} : { service_node_states: [] }) } });
      if (method === "get_quorum_state") {
        const end = Number(body.params?.end_height ?? height - 1);
        const start = Number(body.params?.start_height ?? end);
        return Response.json({ result: { status: "OK", untrusted: state.invalidQuorums.has(url.hostname),
          quorums: Array.from({ length: end - start + 1 }, (_, index) => ({
            height: start + index, quorum: { validators: [], workers: [] },
          })) } });
      }
      throw new Error(`Unexpected RPC ${method}`);
    },
  });
  const modules = new Map();
  async function load(url) {
    if (modules.has(url.href)) return modules.get(url.href);
    const source = await readFile(url, "utf8");
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022 } }).outputText;
    const sourceModule = new vm.SourceTextModule(compiled, { context, identifier: url.href });
    modules.set(url.href, sourceModule);
    return sourceModule;
  }
  const entry = new vm.SourceTextModule(`
    export { networkPreviewSnapshot } from "./network";
    export { transactionPoolSnapshot } from "./transaction-pool";
    export { serviceNodeStatesRequest } from "./service-nodes";
    export { latestQuorumSnapshot } from "./quorums";
    export { quorumPageSnapshot } from "./quorums";
  `, { context, identifier: new URL("../worker/test-entry.ts", import.meta.url).href });
  await entry.link((specifier, parent) => load(new URL(`${specifier}.ts`, parent.identifier)));
  await entry.evaluate();
  return { state, calls, cancelled, timers, ...entry.namespace,
    gate(node) {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      state.gates.set(node, { promise });
      return resolve;
    },
    async advance(ms) {
      const end = now + ms;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        now = next[1].due; timers.delete(next[0]); next[1].callback(); await settle();
      }
      now = end; await settle();
    },
  };
}

test("two verified pools return before the third node timeout and cancel its unused requests", async () => {
  const h = await harness();
  const pending = h.transactionPoolSnapshot();
  const waiting = Symbol("waiting");
  const result = await Promise.race([pending, settle().then(() => waiting)]);
  assert.notEqual(result, waiting, "two validated pools must not wait for a third source");
  assert.equal(result.available, true);
  assert.equal(result.count, 1);
  assert.equal(result.totalBytes, 321);
  assert.equal(result.transactions[0].hash, txHash);
  assert.equal(result.transactions[0].fee, 17);
  assert.equal(result.transactions[0].inputs, 1);
  assert.equal(result.transactions[0].outputs, 1);
  assert.equal(h.cancelled.filter((call) => call.node === nodes[0]).length, 2);
  await settle();
  assert.deepEqual([...new Set(h.calls.map((call) => call.node))].sort(), [...nodes].sort());
  assert.equal(h.timers.size, 0);
});

test("one valid pool and two malformed pools cannot be reported as an empty verified pool", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.invalidPools.add(nodes[0]); h.state.invalidPools.add(nodes[1]);
  await assert.rejects(h.transactionPoolSnapshot(), /at least two synchronized/i);
  assert.equal(h.timers.size, 0);
});

test("pools at different heights cannot claim synchronized coverage", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.heights.set(nodes[0], 102);
  await assert.rejects(h.transactionPoolSnapshot(), /at least two synchronized/i);
  assert.equal(h.timers.size, 0);
});

test("the daemon's omitted empty pool list remains available when get_info confirms zero transactions", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.emptyPools = new Set(nodes);
  const result = await h.transactionPoolSnapshot();
  assert.equal(result.available, true);
  assert.equal(result.count, 0);
  assert.equal(result.totalBytes, 0);
  assert.equal(result.transactions.length, 0);
  assert.equal(h.calls.filter((call) => call.method === "/get_transactions").length, 0);
  assert.equal(h.timers.size, 0);
});

test("service-node source selection cancels both reads from an unused stalled node", async () => {
  const h = await harness();
  const result = await h.serviceNodeStatesRequest();
  assert.equal(result.data.info.height, 101);
  await settle();
  assert.equal(h.cancelled.filter((call) => call.node === nodes[0]).length, 2);
  assert.equal(h.timers.size, 0);
});

test("quorum source selection cancels an unused stalled node", async () => {
  const h = await harness();
  const result = await h.latestQuorumSnapshot();
  assert.equal(result.height, 100);
  await settle();
  assert.equal(h.cancelled.filter((call) => call.node === nodes[0]).length, 1);
  assert.equal(h.timers.size, 0);
});

test("a fast incomplete service-node response cannot win over a validated fallback", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.invalidServiceNodes.add(nodes[0]);
  h.state.stalled.add(nodes[2]);
  const release = h.gate(nodes[1]);
  const pending = h.serviceNodeStatesRequest();
  const waiting = Symbol("waiting");
  assert.equal(await Promise.race([pending, settle().then(() => waiting)]), waiting);
  release();
  const result = await pending;
  assert.equal(result.node, `http://${nodes[1]}:16061`);
  assert.equal(result.data.info.height, 101);
  await settle();
  assert.equal(h.timers.size, 0);
});

test("concurrent identical quorum readers share a validated winner without cancelled-cache poisoning", async () => {
  const h = await harness();
  const [first, second] = await Promise.all([h.latestQuorumSnapshot(), h.latestQuorumSnapshot()]);
  assert.equal(first.height, 100);
  assert.equal(second.height, 100);
  assert.equal(h.calls.filter((call) => call.method === "get_quorum_state").length, 3);
  assert.equal((await h.latestQuorumSnapshot()).height, 100);
  assert.equal(h.calls.length, 3);
  await settle();
  assert.equal(h.cancelled.length, 1);
  assert.equal(h.timers.size, 0);
});

test("quorum ranges at different requested heights stay isolated while stalled reads are cancelled", async () => {
  const h = await harness();
  const [older, newer] = await Promise.all([h.quorumPageSnapshot(90, 0), h.quorumPageSnapshot(100, 0)]);
  assert.equal(older.records[0].height, 90);
  assert.equal(newer.records[0].height, 100);
  assert.equal(older.records.length, 5);
  assert.equal(newer.records.length, 5);
  await settle();
  assert.equal(h.cancelled.length, 2);
  assert.equal(h.timers.size, 0);
});

test("all failed source selections clean their timers and permit a later successful retry", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.invalidServiceNodes = new Set(nodes);
  h.state.invalidQuorums = new Set(nodes);
  await assert.rejects(h.serviceNodeStatesRequest());
  await assert.rejects(h.latestQuorumSnapshot());
  assert.equal(h.timers.size, 0);
  h.state.invalidServiceNodes.clear();
  h.state.invalidQuorums.clear();
  assert.equal((await h.serviceNodeStatesRequest()).data.info.height, 101);
  assert.equal((await h.latestQuorumSnapshot()).height, 100);
  assert.equal(h.timers.size, 0);
});

test("two healthy pools remain available when the third pool response is malformed", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.invalidPools.add(nodes[0]);
  const result = await h.transactionPoolSnapshot();
  assert.equal(result.available, true);
  assert.equal(result.count, 1);
  assert.equal(result.transactions[0].hash, txHash);
  assert.equal(h.timers.size, 0);
});

test("two complete pool sources cancel a third source stalled on transaction details", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.stalledDetails.add(nodes[0]);
  const pending = h.transactionPoolSnapshot();
  const waiting = Symbol("waiting");
  const result = await Promise.race([pending, settle().then(() => waiting)]);
  assert.notEqual(result, waiting);
  assert.equal(result.count, 1);
  await settle();
  assert.equal(h.cancelled.filter((call) => call.node === nodes[0] && call.method === "/get_transactions").length, 1);
  assert.equal(h.timers.size, 0);
});

test("missing transaction details cannot produce an available empty pool", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.invalidDetails.add(nodes[0]); h.state.invalidDetails.add(nodes[1]);
  await assert.rejects(h.transactionPoolSnapshot(), /at least two synchronized/i);
  assert.equal(h.timers.size, 0);
});

test("transactions confirmed between pool reads and detail validation leave the pending pool", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.confirmed = new Set(nodes);
  const result = await h.transactionPoolSnapshot();
  assert.equal(result.available, true);
  assert.equal(result.count, 0);
  assert.equal(result.totalBytes, 0);
  assert.equal(result.transactions.length, 0);
  assert.equal(h.timers.size, 0);
});

test("simultaneous pool refreshes share one verified result and cancel the unused source", async () => {
  const h = await harness();
  const [first, second] = await Promise.all([h.transactionPoolSnapshot(), h.transactionPoolSnapshot()]);
  assert.strictEqual(first, second);
  assert.equal(first.count, 1);
  assert.equal(h.calls.filter((call) => call.method === "/get_transactions").length, 2);
  await settle();
  assert.equal(h.cancelled.length, 2);
  assert.equal(h.timers.size, 0);
});

test("a pool outage reports failure, cleans all timers, and recovers on the next refresh", async () => {
  const h = await harness();
  h.state.stalled = new Set(nodes);
  const rejected = assert.rejects(h.transactionPoolSnapshot(), /at least two synchronized/i);
  await settle();
  await h.advance(15_000);
  await rejected;
  assert.equal(h.timers.size, 0);
  assert.equal(h.cancelled.length, 6);
  h.state.stalled.clear();
  assert.equal((await h.transactionPoolSnapshot()).count, 1);
  assert.equal(h.timers.size, 0);
});


test("preview keeps the network info and latest header together through failover", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.infos.set(nodes[0], { top_block_hash: "c".repeat(64) });
  h.state.heights.set(nodes[1], 102);
  h.state.headers.set(nodes[1], { hash: tipHash(101).toUpperCase() });
  const result = await h.networkPreviewSnapshot();
  assert.equal(result.network.height, 101);
  assert.equal(result.network.topHash, tipHash(101));
  assert.equal(result.network.synced, true);
  assert.equal(result.node, nodes[1]);
  assert.deepEqual(h.calls.map((call) => call.node), [nodes[0], nodes[0], nodes[1], nodes[1]]);
  await h.networkPreviewSnapshot();
  assert.equal(h.calls.length, 4, "only cache the verified pair");
  assert.equal(h.timers.size, 0);
});

test("preview never joins two complementary but individually conflicting tips", async () => {
  const h = await harness();
  h.state.stalled.clear();
  h.state.headers.set(nodes[0], { height: 101, hash: tipHash(101) });
  h.state.heights.set(nodes[1], 102);
  h.state.headers.set(nodes[1], { height: 100, hash: tipHash(100) });
  h.state.tipResults.set(nodes[2], { untrusted: true });
  await assert.rejects(h.networkPreviewSnapshot(), /inconsistent/);
  assert.equal(h.calls.length, 6);
  assert.equal(h.timers.size, 0);
  h.state.headers.clear();
  assert.equal((await h.networkPreviewSnapshot()).network.height, 100);
});

test("preview rejects disconnected, stale, invalid or unsynchronized sources", async () => {
  const h = await harness();
  h.state.stalled.clear();
  for (const [field, damage] of [
    ["infos", { mainnet: false }], ["infos", { nettype: "testnet" }], ["infos", { untrusted: true }],
    ["infos", { synchronized: false }], ["infos", { busy_syncing: true }], ["infos", { offline: true }],
    ["infos", { target_height: 102 }], ["infos", { top_block_hash: undefined }], ["infos", { top_block_hash: "0".repeat(64) }],
    ["headers", { height: 99 }], ["headers", { timestamp: 1_799_999_099 }], ["headers", { timestamp: 1_800_000_061 }],
    ["headers", { orphan_status: true }], ["headers", { major_version: 0 }], ["tipResults", { status: undefined }],
  ]) {
    for (const node of nodes) h.state[field].set(node, damage);
    await assert.rejects(h.networkPreviewSnapshot(), /inconsistent/);
    h.state[field].clear();
    assert.equal(h.timers.size, 0);
  }
});

test("preview shares a single hedge and cancels the unused pair at a stalled source", async () => {
  const h = await harness();
  const pending = Promise.all([h.networkPreviewSnapshot(), h.networkPreviewSnapshot()]);
  await settle();
  await h.advance(349);
  assert.equal(h.calls.length, 2);
  await h.advance(1);
  const snapshots = await pending;
  assert.ok(snapshots.every((result) => result.node === nodes[1]));
  assert.equal(h.calls.length, 4);
  assert.equal(h.cancelled.length, 2);
  assert.equal(h.timers.size, 0);
});

test("post-activation preview never publishes a derived mining rate", async () => {
  const h = await harness();
  h.state.stalled.clear();
  for (const node of nodes) h.state.headers.set(node, { major_version: 17 });
  const { network } = await h.networkPreviewSnapshot();
  assert.equal(network.hardFork, 17);
  assert.equal(network.hashrate, null);
  assert.equal(network.difficulty, 18_000);
});
