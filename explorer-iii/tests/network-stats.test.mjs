import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";
import { JUDECOIN_RPC_NODES, JUDECOIN_EMISSION_API } from "../worker/constants.ts";

const tip = 909_952;
const instant = 1_800_000_000;
const hash = height => (height + 1).toString(16).padStart(64, "0");
const request = new Request("https://explorer.example/api/network-stats");

async function fixture({ edge = new Map() } = {}) {
  const state = {
    now: instant, tip, infos: [{}, {}, {}], calls: [], writes: [], pending: new Set(),
    supply: { status: "success", data: { blk_no: tip, coinbase: 41_940_746_754_215_424 } },
    checkpoint: {
      type: "ServiceNode", height: tip - 4, block_hash: hash(tip - 4),
      signatures: Array.from({ length: 20 }, (_, voter_index) => ({ voter_index, signature: hash(voter_index).repeat(2) })),
    },
    interval: 180,
    untrusted: false,
    header: row => row,
  };
  const context = vm.createContext({
    URL, Request, Response, Headers, AbortController,
    Date: class extends Date { static now() { return state.now * 1_000; } },
    setTimeout(callback, delay) {
      const timer = setTimeout(() => { state.pending.delete(timer); callback(); }, delay);
      state.pending.add(timer); return timer;
    },
    clearTimeout(timer) { state.pending.delete(timer); clearTimeout(timer); },
    caches: { default: {
      match: async key => edge.get(key.url)?.clone(),
      put: async (key, response) => { edge.set(key.url, response.clone()); },
    } },
    fetch: async (input, init) => {
      const url = new URL(input);
      const index = JUDECOIN_RPC_NODES.indexOf(url.origin);
      const { method = url.pathname, params } = init.body ? JSON.parse(init.body) : {};
      state.calls.push({ method, index, params });
      if (input === JUDECOIN_EMISSION_API) return Response.json(state.supply);
      assert.ok(index !== -1);
      if (method === "/get_info") {
        if (!state.infos[index]) throw new Error("RPC offline");
        return Response.json({ status: "OK", untrusted: false, mainnet: true,
          nettype: "mainnet", height: state.tip + 1, top_block_hash: hash(state.tip),
          immutable_height: tip - 8, immutable_block_hash: hash(tip - 8), ...state.infos[index] });
      }
      if (method === "get_checkpoints") {
        if (!state.checkpoint) return Response.json({ error: { message: "Unsupported method" } });
        return Response.json({ result: { status: "OK", untrusted: false, checkpoints: [state.checkpoint] } });
      }
      if (method === "get_block_headers_range") {
        const { start_height: start, end_height: end } = params;
        const headers = Array.from({ length: end - start + 1 }, (_, offset) => {
          const h = start + offset;
          return state.header({
            height: h, hash: hash(h), prev_hash: hash(h - 1), orphan_status: false,
            timestamp: instant - 10 + (h - tip) * state.interval,
            num_txes: h === tip - 480 ? 19 : 2,
          }, index);
        });
        return Response.json({ result: { status: "OK", untrusted: state.untrusted, headers } });
      }
      throw Error("Unexpected method");
    },
  });
  const modules = new Map();
  async function load(url) {
    if (!modules.has(url.href)) {
      const source = stripTypeScriptTypes(await readFile(url, "utf8"));
      modules.set(url.href, new vm.SourceTextModule(source, { context, identifier: url.href }));
    }
    return modules.get(url.href);
  }
  const entry = await load(new URL("../worker/network-stats.ts", import.meta.url));
  await entry.link((name, from) => load(new URL(name + ".ts", from.identifier)));
  await entry.evaluate();
  state.read = async (status = 200, req = request) => {
    const res = await entry.namespace.networkStatsResponse(req, { waitUntil(promise) { state.writes.push(promise); } });
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "no-store");
    await Promise.all(state.writes);
    return res.json();
  };
  return state;
}

test("statistics count only non-reward transactions in a bracketed trailing 24h window", async () => {
  const h = await fixture();
  const stats = await h.read();
  assert.equal(stats.height, tip);
  assert.equal(stats.topHash, hash(tip));
  assert.deepEqual(stats.window, { start: instant - 86_400, end: instant, transactions: 960, blocks: 480, averageBlockSeconds: 180 });
  assert.deepEqual(stats.sync, { state: "matched", responding: 3, total: 3, matched: 3 });
  assert.deepEqual(stats.checkpoint, { height: tip - 4, hash: hash(tip - 4), signatures: 20 });
  assert.equal(stats.immutableHeight, tip - 8);
  assert.deepEqual(stats.supply, { height: tip, coinbase: h.supply.data.coinbase });
  assert.equal(h.pending.size, 0);
  assert.equal(h.calls.length, 6);

  h.now += 171;
  const later = await h.read();
  assert.equal(later.window.blocks, 479);
  assert.equal(later.window.transactions, 958);
  assert.equal(h.calls.filter(c => c.method === "get_block_headers_range").length, 1);
  h.now += 24; h.tip++;
  const extended = await h.read();
  assert.equal(extended.window.blocks, 480);
  const params = h.calls.filter(c => c.method === "get_block_headers_range").at(-1).params;
  assert.equal(params.start_height, tip);
  assert.equal(params.end_height, tip + 1);
});

test("day interval uses actual timestamps and refuses to extrapolate when the oldest header is too new", async () => {
  const h = await fixture();
  h.interval = 200;
  const complete = await h.read();
  assert.equal(complete.window.averageBlockSeconds, 200);
  assert.equal(complete.window.blocks, 432);
  const short = await fixture();
  short.interval = 150;
  assert.equal((await short.read()).window, null);
});

test("an extension with a replaced anchor rebuilds the whole window from the new branch", async () => {
  const h = await fixture();
  assert.equal((await h.read()).window.transactions, 960);
  h.now += 180;
  h.tip++;
  const fork = n => n >= tip - 10 ? hash(n + 1_000) : hash(n);
  h.infos = h.infos.map(() => ({ top_block_hash: fork(h.tip) }));
  h.header = row => ({
    ...row, hash: fork(row.height), prev_hash: fork(row.height - 1), num_txes: row.height >= tip - 10 ? 0 : 2,
  });
  const switched = await h.read();
  assert.equal(switched.window.transactions, 936);
  assert.equal(switched.checkpoint, null);
  assert.equal(switched.immutableHeight, null);
  assert.equal(switched.topHash, fork(h.tip));
  assert.equal(h.calls.filter(c => c.method === "get_block_headers_range").length, 3);
});

test("all statistics share fixed-source reads, cache only fresh results and accept lower verified tips", async () => {
  const edge = new Map();
  const h = await fixture({ edge });
  const [a, b] = await Promise.all([h.read(), h.read(200, new Request(request.url + "?url=invalid"))]);
  assert.deepEqual(a, b);
  assert.equal(h.calls.length, 6);
  assert.equal(edge.size, 1);
  assert.equal(h.pending.size, 0);
  const second = await fixture({ edge });
  assert.deepEqual(await second.read(), a);
  assert.equal(second.calls.length, 0);
  second.now += 21;
  second.tip -= 2;
  const rollback = await second.read();
  assert.equal(rollback.height, tip - 2);
  assert.equal(rollback.topHash, hash(tip - 2));
  assert.equal(rollback.supply, null);
  assert.equal(rollback.sync.state, "matched");
  assert.equal(second.pending.size, 0);
});

test("missed peers, differing heights, same-height conflicts and conflicting ancestors are distinct", async () => {
  const h = await fixture();
  h.infos[2] = { untrusted: true };
  assert.deepEqual((await h.read()).sync, { state: "partial", responding: 2, matched: 2, total: 3 });
  h.now += 21;
  h.infos[2] = { height: tip, top_block_hash: hash(tip - 1) };
  assert.deepEqual((await h.read()).sync, { state: "lagging", responding: 3, matched: 2, total: 3 });
  h.now += 21;
  h.infos[2].top_block_hash = "e".repeat(64);
  assert.equal((await h.read()).sync.state, "conflict");
  h.now += 21;
  h.infos[2].height = tip + 1;
  const conflict = await h.read();
  assert.equal(conflict.sync.state, "conflict");
  assert.equal(conflict.window, null);
  assert.equal(conflict.height, null);
  assert.equal(conflict.topHash, null);
  assert.equal(conflict.sync.matched, 0);
});

test("malformed agreement in edge storage never authorizes a chain change", async () => {
  const edge = new Map();
  const h = await fixture({ edge });
  const valid = await h.read();
  edge.set([...edge.keys()][0], Response.json({ ...valid, topHash: "invalid" }));
  const next = await fixture({ edge });
  assert.deepEqual(await next.read(), valid);
  assert.equal(next.calls.length, 6);
});

test("stale tips, wrong networks and unreachable sources cannot claim synchronization", async () => {
  const h = await fixture();
  h.now += 950;
  const stale = await h.read();
  assert.equal(stale.sync.state, "stale");
  assert.equal(stale.sync.matched, 0);
  assert.equal(stale.window, null);
  h.now += 21;
  h.infos = [{ testnet: true }, { offline: true }, null];
  const result = await h.read(503);
  assert.equal(result.sync.state, "unavailable");
  assert.equal(result.height, null);
  assert.equal(result.checkpoint, null);
  assert.equal(h.pending.size, 0);
});

test("mismatching chain tips or malformed header ancestry never yield a transaction count", async () => {
  const h = await fixture();
  h.header = row => row.height === tip - 5 ? { ...row, prev_hash: "c".repeat(64) } : row;
  const result = await h.read();
  assert.equal(result.window, null);
  assert.equal(result.checkpoint, null);
  h.header = row => row.height === tip ? { ...row, hash: "b".repeat(64) } : row;
  h.now += 21;
  assert.equal((await h.read(503)).sync.state, "unavailable");
  h.header = row => row;
  h.untrusted = undefined;
  h.now += 21;
  assert.equal((await h.read(503)).sync.state, "unavailable");
});

test("an immutable header never substitutes for a missing, mismatched or duplicate-vote checkpoint", async () => {
  const h = await fixture();
  const vote = { voter_index: 1 };
  for (const checkpoint of [
    { ...h.checkpoint, type: "Hardcoded" },
    { ...h.checkpoint, signatures: [vote, vote] },
    { ...h.checkpoint, signatures: [h.checkpoint.signatures[0], { ...h.checkpoint.signatures[0], voter_index: 2 }] },
    { ...h.checkpoint, signatures: [{ ...vote, signature: "0".repeat(128) }] },
    { ...h.checkpoint, block_hash: hash(tip - 1) },
    { ...h.checkpoint, signatures: [] },
    null,
  ]) {
    h.checkpoint = checkpoint;
    const stats = await h.read();
    assert.equal(stats.checkpoint, null);
    assert.equal(stats.immutableHeight, tip - 8);
    assert.equal(stats.window.transactions, 960);
    h.now += 21;
  }
});

test("supply excludes future, stale, zero and invalid readings independently of the activity window", async () => {
  const h = await fixture();
  const coinbase = h.supply.data.coinbase;
  for (const data of [
    { blk_no: tip - 6, coinbase }, { blk_no: tip + 1, coinbase }, { blk_no: tip, coinbase: 0 },
    { blk_no: tip, coinbase: "unknown" }, null,
  ]) {
    h.supply.data = data;
    const stats = await h.read();
    assert.equal(stats.supply, null);
    assert.ok(stats.window);
    h.now += 21;
  }
  h.supply.data = { blk_no: tip - 5, coinbase };
  assert.equal((await h.read()).supply.height, tip - 5);
});

test("only GET is accepted, with no upstream access for rejected requests", async () => {
  const h = await fixture();
  await h.read(405, new Request(request, { method: "POST" }));
  assert.equal(h.calls.length, 0);
});
