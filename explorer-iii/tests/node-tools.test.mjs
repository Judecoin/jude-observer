import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

async function source(path, modules = {}, globals = {}) {
  const body = await readFile(new URL(path + ".ts", import.meta.url), "utf8");
  const code = ts.transpileModule(body, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, crypto, TextEncoder, Response, setTimeout, clearTimeout, AbortController, ...globals,
    require(name) { assert.ok(name in modules, name); return modules[name]; },
  });
  return exports;
}

const staking = await source("../app/explorer/stake-address");
const model = await source("../app/explorer/node-tools", {
  "./stake-address": staking, "./formatters": await source("../app/explorer/formatters"),
});
const worker = await source("../worker/service-nodes", {
  "./rpc": {}, "./responses": {}, "../app/explorer/stake-address": staking,
  "./fork": { buildUpgradeReadiness: () => undefined, normalizeNodeVersion: () => "4.1.0" },
});
const now = 1_800_000_000;
const topHash = "d".repeat(64);
const network = { height: 200, targetSeconds: 180, synced: true, targetVerified: true, topHash, latestBlockTimestamp: now };
const operator = "J" + "1".repeat(96);
const contributor = "J" + "a".repeat(96);
const state = (letter, overrides) => ({
  service_node_pubkey: letter.repeat(64), active: true, funded: true, registration_height: 10,
  total_contributed: 23_600_000_000_001, staking_requirement: 23_600_000_000_001, requested_unlock_height: 0,
  last_reward_block_height: 100, last_reward_transaction_index: 4, last_uptime_proof: now - 60,
  operator_address: operator, contributors: [{ address: operator }, { address: contributor }],
  ...overrides,
});
const states = [
  state("a"), state("b", { last_reward_transaction_index: 2, contributors: [{ address: operator }] }),
  state("c", { last_reward_block_height: 110, active: false, last_uptime_proof: 0 }),
  state("d", { last_reward_block_height: 112, requested_unlock_height: 203, last_uptime_proof: now - 7_201 }),
];
const snapshot = { ...worker.buildServiceNodesSnapshot(states, network.height), topHash };
const keys = new Set(snapshot.nodes.map((node) => node.publicKey));

test("batch keys are exact and deduplicated, fragments work only on their own, malformed terms fail closed", () => {
  const select = (raw, filter = "all") => model.filterNodeList(snapshot.nodes, model.parseNodeSearch(raw), filter, now);
  assert.equal(select("AAAAAA").length, 1);
  assert.equal(select(["A".repeat(64), "b".repeat(64), "a".repeat(64)].join("，\n")).length, 2);
  for (const raw of [" ,; ", "aaaaa", "a".repeat(65), "aaaaaa bbbbbb", contributor.slice(0, -1),
    "a".repeat(64) + ";oops", new Array(101).fill("a".repeat(64)).join(" "), "0".repeat(12_001)]) {
    assert.ok(model.parseNodeSearch(raw).error);
    assert.equal(select(raw).length, 0);
  }
  assert.equal(select("", "active").length, 3);
  assert.equal(select("", "proof").length, 2);
  assert.equal(select("", "decommissioned").length, 1);
  assert.equal(select("", "unlocking").length, 1);
  assert.equal(select("aaaaaa", "proof").length, 0);
  assert.equal(model.proofAlert(now - 7_200, now), false);
  assert.equal(model.filterNodeList(snapshot.nodes, model.parseNodeSearch(contributor), "all", now).length, 0);
});

test("registration index excludes clear addresses and expired stake, validates coverage and tip, and bounds work", async () => {
  const index = await worker.buildStakeAddressIndex([...states, state("e", { requested_unlock_height: 190 })], 200, topHash);
  assert.equal(index.rows.length, 4);
  assert.equal(index.incomplete, false);
  assert.equal(index.rows[0][1].length, 2, "operator counted once");
  for (const address of [operator, contributor]) {
    assert.ok(index.rows[0][1].includes(await staking.stakeAddressDigest(address, topHash)));
    assert.ok(!JSON.stringify([snapshot, index]).includes(address));
  }
  assert.ok(staking.matchesStakeSnapshot(index, 200, topHash, keys));
  assert.ok(!staking.matchesStakeSnapshot(index, 201, topHash, keys));
  assert.ok(!staking.matchesStakeSnapshot(index, 200, "e".repeat(64), keys));
  assert.ok(!staking.matchesStakeSnapshot({ ...index, rows: [...index.rows.slice(1), index.rows[1]] }, 200, topHash, keys));
  const partial = await worker.buildStakeAddressIndex([state("a", { operator_address: "private", contributors: [] })], 200, topHash);
  assert.equal(partial.incomplete, true);
  assert.equal(partial.rows[0][1].length, 0);
  for (const invalid of [operator.toLowerCase(), "J" + "0".repeat(96), "seed phrase", contributor.slice(1), contributor + "a"]) {
    assert.equal(staking.isStakeAddress(invalid), false);
  }
  await assert.rejects(worker.buildStakeAddressIndex(Array(staking.STAKE_INDEX_MAX_NODES + 1), 200, topHash));
  await assert.rejects(worker.buildStakeAddressIndex([state("a", { contributors: Array(10) })], 200, topHash));
});

test("turn estimates use the full active queue and reject incomplete lists, unverified tips, omitted tie-breakers and exits", () => {
  const turns = model.estimateNodeRewards(snapshot, network);
  assert.equal(turns.size, 2);
  assert.equal(turns.get("b".repeat(64)).time, now + 180);
  assert.equal(turns.get("a".repeat(64)).height, 202);
  for (const change of [{ targetVerified: false }, { synced: false }, { topHash: "e".repeat(64) }, { targetSeconds: 0 }]) {
    assert.equal(model.estimateNodeRewards(snapshot, { ...network, ...change }).size, 0);
  }
  for (const change of [{ active: 99 }, { total: 1 },
    { nodes: snapshot.nodes.map((node) => ({ ...node, rewardIndex: undefined })) },
    { nodes: snapshot.nodes.map((node) => ({ ...node, rewardIndex: 0 })) }]) {
    assert.equal(model.estimateNodeRewards({ ...snapshot, ...change }, network).size, 0);
  }
});

test("CSV exports every matching row with exact units and no query, registration address or executable formula", () => {
  const rows = Array.from({ length: 61 }, () => ({
    ...snapshot.nodes.at(-1), operatorAddress: operator, version: ' \t=SUM(1,2)"\r\nmore',
  }));
  const csv = model.nodeCsv(rows, 200, model.estimateNodeRewards(snapshot, network), now);
  assert.equal(csv.trim().split("\r\n").length, 62);
  assert.ok(csv.includes('"23600.000000001"'));
  assert.ok(csv.includes('"\'  =SUM(1,2)""  more"'));
  assert.ok(!csv.includes(operator));
  assert.ok(csv.includes(" UTC"));
});

test("browser lookups send only a fixed GET for valid addresses, verify case locally and discard stale tips", async () => {
  const calls = [], slots = [];
  let cursor = 0;
  function changed(i, deps) {
    return !slots[i] || deps.some((value, pos) => slots[i].deps[pos] !== value);
  }
  const react = {
    useState(initial) {
      const i = cursor++;
      slots[i] ??= { value: initial };
      return [slots[i].value, (value) => { slots[i].value = value; }];
    },
    useMemo(fn, deps) {
      const i = cursor++;
      if (changed(i, deps)) slots[i] = { value: fn(), deps };
      return slots[i].value;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (changed(i, deps)) { slots[i]?.cleanup?.(); slots[i] = { cleanup: fn(), deps }; }
    },
  };
  const index = await worker.buildStakeAddressIndex(states, 200, topHash);
  const { useNodeTools: renderTools } = await source("../app/explorer/hooks/use-node-tools", {
    react, "../node-tools": model, "../stake-address": staking,
  }, { fetch: async (url, init) => { calls.push({ url, init }); return Response.json(index); } });
  const render = (query, tip = network) => {
    cursor = 0;
    return renderTools(snapshot, 200, new Date(now * 1000).toISOString(), tip, query, now * 1000, true);
  };
  const search = async (query) => {
    for (let i = 0; i < 50; i++) {
      const result = render(query);
      if (!result.message) return result;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.fail("Address lookup did not settle");
  };
  for (const query of ["", "aaaaaa", "a".repeat(64), contributor + " secret", "private material"]) render(query);
  assert.equal(calls.length, 0);
  assert.equal((await search(operator)).nodes.length, 4);
  assert.equal((await search(contributor)).nodes.length, 3);
  assert.equal((await search(contributor.toUpperCase())).nodes.length, 0);
  assert.equal(render(operator, { ...network, height: 201 }).nodes.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/stake-address-index");
  assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[0].init.referrerPolicy, "no-referrer");
  assert.equal(calls[0].init.credentials, "omit");
  assert.ok(!JSON.stringify(calls).includes(operator));
});

test("the worker exposes only public-key digests and matching tip metadata, and fails closed on untrusted RPCs", async () => {
  const requests = [];
  let untrusted = false;
  const rpc = await source("../worker/rpc", { "./constants": await source("../worker/constants") }, {
    fetch: async (url, init) => {
      if (url.endsWith("/get_info")) return Response.json({
        height: network.height + 1, top_block_hash: topHash, mainnet: true, nettype: "mainnet", untrusted, status: "OK",
      });
      requests.push(JSON.parse(init.body));
      return Response.json({ result: { status: "OK", service_node_states: states } });
    },
  });
  const endpoint = await source("../worker/service-nodes", {
    "./rpc": rpc, "./responses": await source("../worker/responses"), "../app/explorer/stake-address": staking,
    "./fork": { buildUpgradeReadiness: () => undefined, normalizeNodeVersion: () => "4.1.0" },
  });
  const live = await endpoint.serviceNodesLiveSnapshot();
  assert.equal(live.serviceNodes.topHash, topHash);
  assert.equal(requests[0].method, "get_service_nodes");
  assert.equal(requests[0].params.fields.operator_address, true);
  assert.equal(requests[0].params.fields.last_reward_transaction_index, true);
  assert.equal(requests[0].params.service_node_pubkeys, undefined);
  const reads = requests.length;
  const response = await endpoint.serviceNodeAddressIndexResponse();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const data = await response.json();
  assert.ok(staking.matchesStakeSnapshot(data, network.height, topHash, keys));
  assert.ok(!JSON.stringify([data, live, requests]).includes(operator));
  assert.equal(requests.length, reads, "reuses existing paired snapshot");
  untrusted = true;
  rpc.rpcResponseCache.clear();
  assert.equal((await endpoint.serviceNodeAddressIndexResponse()).status, 503);
});

test("batch limits count pasted entries separately from the deduplicated matches", () => {
  const batch = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(64, "0"));
  for (const separator of ["\n", "\r\n", ", ", "，"]) {
    const data = model.parseNodeSearch(batch.join(separator));
    assert.equal(data.entryCount, 100);
    assert.equal(data.keys.size, 100);
    assert.equal(data.error, "");
    const overflow = model.parseNodeSearch([...batch, operator].join(separator));
    assert.equal(overflow.entryCount, 101);
    assert.match(overflow.error, /100/);
  }
  const mixed = model.parseNodeSearch([operator, batch[1], batch[1]].join("\n"));
  assert.equal(mixed.entryCount, 3);
  assert.equal(mixed.keys.size, 1);
  assert.equal(mixed.addresses.size, 1);
});
