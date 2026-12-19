import { readProductionSource } from "./helpers/production-source.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const workerSource = await readProductionSource(new URL("../worker/index.ts", import.meta.url));
const sourceFile = ts.createSourceFile("worker/index.ts", workerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function declaration(name) {
  const node = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  assert.ok(node, `Missing production function ${name}`);
  return node.getText(sourceFile);
}

function constant(name) {
  const node = sourceFile.statements.find((statement) => ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some((item) => item.name.getText(sourceFile) === name));
  assert.ok(node, `Missing production constant ${name}`);
  return node.getText(sourceFile);
}

function workerFetchSource() {
  const worker = sourceFile.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .find((statement) => statement.name.getText(sourceFile) === "worker");
  const method = worker?.initializer?.properties.find((property) => property.name?.getText(sourceFile) === "fetch");
  assert.ok(method, "Missing production worker fetch method");
  return method.getText(sourceFile).replace(/^async fetch\(/, "async function workerFetch(");
}

class FixedDate extends Date {
  constructor(...args) { super(...(args.length ? args : [1_700_000_000_000])); }
  static now() { return 1_700_000_000_000; }
}

function productionFunctions(dependencies) {
  const program = [
    declaration("classifyTransaction"),
    declaration("verifiedChainTransactionDetails"),
    declaration("availableChainTransactionDetails"),
    "const CHAIN_TX_BATCH_SIZE = 100; const CHAIN_BLOCK_CONCURRENCY = 4;",
    constant("CHAIN_HASH_LOOKUP_LIMIT"),
    ...["resolveHeaderHashes", "validBlockHashes", "chainHeaders", "chainMinerHash", "chainTransactionRecords", "chainMinerTransaction", "chainBlockDetails"].map(declaration),
    ...["POS_FORK_HEIGHT", "POS_TARGET_PROTOCOL", "POS_TARGET_VERSION"].map(constant),
    ...["ACTIVATION_PROOF_TTL_MS", "ACTIVATION_PROOF_BUDGET_MS", "verifiedActivationProof", "pendingActivationProof"].map(constant),
    declaration("buildForkSnapshot"),
    declaration("activationProofRequest"),
    declaration("forkNetworkSnapshot"),
    declaration("trustedMainnetInfo"),
    declaration("verifiedTip"),
    declaration("chainHeaderSnapshot"),
    declaration("chainSnapshot"),
    declaration("json"),
    declaration("transactionExtra"),
    declaration("blockResponse"),
    declaration("transactionResponse"),
    declaration("serviceNodeResponse"),
    declaration("deregisteredNodesResponse"),
    workerFetchSource(),
    "module.exports = { chainSnapshot, workerFetch };",
  ].join("\n\n");
  const compiled = ts.transpileModule(program, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const testModule = { exports: {} };
  vm.runInNewContext(compiled, {
    module: testModule, exports: testModule.exports, URL, Request, Response, Headers, Error,
    rpcNodePreference: { current: null },
    Date: FixedDate, EXPLORER_PAGE_SIZE: 5, JUDECOIN_EMISSION_API: "https://example.test/emission",
    deregisteredHistory: { nodes: [], sourceHeight: 990, generatedAt: "2023-11-14T00:00:00.000Z" },
    ...dependencies,
  });
  return testModule.exports;
}

function gate() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function flush() {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

const HASH = "a".repeat(64);
const TX = {
  tx_hash: HASH, block_height: 999, block_timestamp: 1_699_999_900, size: 321,
  output_indices: [12], in_pool: false,
  as_json: JSON.stringify({
    version: 2, type: 0, extra: [], unlock_time: 0,
    vin: [{ key: { amount: 0, k_image: "image", key_offsets: [2, 3] } }],
    vout: [{ amount: 0, target: { key: "output" } }],
    rct_signatures: { type: 1, txnFee: 17 },
  }),
};

function header(height, transaction = false) {
  return {
    height, timestamp: 1_699_999_900 - (1_000 - height) * 180,
    hash: height.toString(16).padStart(64, "0"), num_txes: transaction ? 1 : 0,
    tx_hashes: transaction ? [HASH] : [], block_size: 200, difficulty: 18_000,
    reward: 1_017, major_version: 16,
  };
}

function chainHarness({ historical = false, held = [], emissionError = false } = {}) {
  const calls = [];
  const gates = new Map(held.map((name) => [name, gate()]));
  const request = async (name, value) => {
    calls.push(name);
    if (gates.has(name)) await gates.get(name).promise;
    return value;
  };
  const txEnd = historical ? 840 : 1_000;
  const blockEnd = historical ? 990 : 1_000;
  const txHeaders = Array.from({ length: 160 }, (_, index) => header(txEnd - 159 + index, index === 159));
  const blockHeaders = Array.from({ length: 5 }, (_, index) => header(blockEnd - 4 + index, !historical && index === 4));
  const info = { status: "OK", mainnet: true, nettype: "mainnet", untrusted: false, top_block_hash: header(1_000).hash, height: 1_001, target: 180, difficulty: 18_000, hard_fork: 16, version: 3, tx_pool_size: 0, block_weight_median: 1_000, block_weight_limit: 2_000 };
  const functions = productionFunctions({
    hedgedRpcSource: (load) => load("https://rpc.example.test", new AbortController().signal),
    cachedRpcResult: (_key, load) => load(),
    rpcFetchNode: (node, path) => {
      assert.equal(path, "/get_info");
      return request("info", { node, data: info });
    },
    cachedRpcFetch: (path) => {
      assert.equal(path, "/get_transactions");
      return request("transaction-details", { data: { txs: [{ ...TX, block_height: txEnd }] } });
    },
    cachedRpcFetchNode: async () => {
      const result = await request("emission", { data: { status: "success", data: { coinbase: 50_000, blk_no: 1_000 } } });
      if (emissionError) throw new Error("Emission unavailable");
      return result;
    },
    cachedJsonRpc: (method, params) => {
      if (method === "get_block") {
        const selected = blockHeaders.find((item) => item.hash === params.hash);
        assert.ok(selected, "Do not request speculative block heights");
        return request(`block:${selected.height}`, { data: { result: { block_header: selected, json: JSON.stringify({ miner_tx: { vin: [{ gen: { height: selected.height } }], vout: [{}, {}] }, tx_hashes: selected.tx_hashes }) } } });
      }
      assert.fail("Unexpected cached RPC");
    },
    jsonRpcNode: (node, _signal, method, params) => {
      assert.equal(node, "https://rpc.example.test");
      assert.equal(method, "get_block_headers_range");
      if (params.get_tx_hashes == null) return request("tip", { data: { result: { status: "OK", untrusted: false, headers: [header(1_000)] } } });
      const isTransactionRange = params.end_height === txEnd && params.start_height === txEnd - 159;
      return request(isTransactionRange ? "transaction-range" : "block-range", { data: { result: { status: "OK", untrusted: false, headers: isTransactionRange ? txHeaders : blockHeaders } } });
    },
    serviceNodeStatesRequest: (height) => {
      assert.equal(height, 1_000);
      return request("service-nodes", { data: { info: { height: 1_001 }, serviceNodeStates: [{ requested_unlock_height: 0, publicKey: "node" }] } });
    },
    quorumPageSnapshot: (height, page, pageSize) => request("quorum", { live: true, height, page, pageSize, records: [{ height, validators: ["v"], workers: ["w"] }] }),
    buildServiceNodesSnapshot: (nodes, height) => ({ total: nodes.length, active: 1, height }),
  });
  return {
    calls, gates,
    run: () => functions.chainSnapshot(...(historical ? [2, 1] : [])),
    overview: () => functions.chainSnapshot(historical ? 2 : 0, historical ? 1 : 0, 0, 5, 5, 5, true),
  };
}

test("cold chain starts optional supply without waiting for chain info", async () => {
  const harness = chainHarness({ held: ["info", "emission"] });
  const result = harness.run();
  await flush();
  assert.deepEqual(harness.calls, ["emission", "info"]);
  harness.gates.get("info").resolve();
  await flush();
  assert.ok(harness.calls.includes("transaction-details"));
  harness.gates.get("emission").resolve();
  assert.equal((await result).network.minedSupply, 50_000);
});

test("historical ranges and tip overlap before starting block and transaction details together", async () => {
  const harness = chainHarness({ historical: true, held: ["transaction-range", "block-range", "tip", "block:990", "transaction-details"] });
  const result = harness.run();
  await flush();
  assert.ok(harness.calls.includes("transaction-range"));
  assert.ok(harness.calls.includes("block-range"), "Block range must start while transaction range is unresolved");
  assert.ok(harness.calls.includes("tip"), "Independent tip must start alongside both ranges");
  harness.gates.get("transaction-range").resolve();
  harness.gates.get("block-range").resolve();
  await flush();
  assert.ok(!harness.calls.includes("transaction-details"), "Validate the tip before decoding history");
  harness.gates.get("tip").resolve();
  await flush();
  for (const name of ["block:990", "transaction-details"]) {
    assert.ok(harness.calls.includes(name), `${name} must start before any other detail read completes`);
  }
  for (const name of ["block:990", "transaction-details"]) harness.gates.get(name).resolve();
  const snapshot = await result;
  assert.deepEqual(Array.from(snapshot.blocks, (block) => block.height), [990, 989, 988, 987, 986]);
  assert.equal(snapshot.network.height, 1_000);
  assert.equal(snapshot.network.latestBlockTimestamp, 1_699_999_900);
  assert.equal(snapshot.transactions[0].block, 840);
  assert.equal(snapshot.transactions[0].confirmations, 161);
  assert.deepEqual([...harness.calls].sort(), ["emission", "info", "transaction-range", "block-range", "tip", "block:990", "block:989", "block:988", "block:987", "block:986", "transaction-details"].sort());
});

test("chain overlap preserves verified network and transaction/block arithmetic", async () => {
  const harness = chainHarness();
  const snapshot = JSON.parse(JSON.stringify(await harness.run()));
  assert.deepEqual(snapshot.network, {
    height: 1_000, topHash: header(1_000).hash, difficulty: 18_000, targetSeconds: 180, targetVerified: true, hashrate: 100,
    hardFork: 16, protocol: "3", txPoolSize: 0, blockSizeMedian: 1_000, blockSizeLimit: 2_000,
    coinbase: null, fees: null, minedSupply: 50_000, supplyHeight: 1_000, supplySource: "Judecoin emission index API",
    latestBlockTimestamp: 1_699_999_900, latestBlockAgeSeconds: 100, synced: true,
    fork: {
      activationHeight: 882300, targetProtocol: 17, targetVersion: "4.0.0", currentProtocol: 16,
      phase: "scheduled", blocksRemaining: 881300, blocksSinceActivation: 0,
      estimatedActivationAt: new Date(FixedDate.now() + 881300 * 180000).toISOString(),
      observedAt: new Date(FixedDate.now()).toISOString(), activationBlock: null,
    },
  });
  assert.deepEqual(snapshot.blocks[0], {
    height: 1_000, timestamp: 1_699_999_900, hash: "3e8".padStart(64, "0"), txs: 1, size: 200,
    difficulty: 18_000, fee: 17, reward: 1_000, inputs: 1, outputs: 3,
  });
  assert.deepEqual(snapshot.transactions, [{
    hash: HASH, block: 1_000, timestamp: 1_699_999_900, size: 321, confirmations: 1,
    txType: "transfer", fee: 17, reward: 0, inputs: 1, outputs: 1,
  }]);
  assert.equal(snapshot.serviceNodes, null);
  assert.equal(snapshot.serviceNodesHeight, null);
  assert.deepEqual(snapshot.pagination, { blockPage: 0, transactionPage: 0, pageSize: 5, transactionScanSize: 160 });
  assert.equal(harness.calls.filter((call) => call.endsWith("-range")).length, 1, "Default page still uses one header range");
  assert.equal(harness.calls.filter((call) => call.startsWith("block:")).length, 5);
  assert.ok(!harness.calls.includes("tip"), "Do not add an unnecessary live-tip request");
});

test("overlapped optional supply failure keeps the existing null supply contract", async () => {
  const snapshot = await chainHarness({ emissionError: true }).run();
  assert.equal(snapshot.live, true);
  assert.equal(snapshot.network.minedSupply, null);
  assert.equal(snapshot.network.supplyHeight, null);
  assert.equal(snapshot.network.supplySource, null);
});

test("a cold header preview returns actual rows without waiting for any decoded block, transaction or supply", async () => {
  const harness = chainHarness({ held: ["emission", "block:1000", "transaction-details"] });
  const snapshot = await harness.overview();
  assert.equal(snapshot.pendingDetails, true);
  assert.equal(snapshot.network.height, 1_000);
  assert.deepEqual(Array.from(snapshot.blocks, (block) => block.height), [1_000, 999, 998, 997, 996]);
  for (const block of snapshot.blocks) {
    assert.equal(block.fee, null);
    assert.equal(block.reward, null);
    assert.equal(block.inputs, null);
    assert.equal(block.outputs, null);
  }
  assert.equal(snapshot.transactions.length, 0);
  assert.equal(snapshot.network.minedSupply, null);
  assert.deepEqual(harness.calls, ["info", "block-range"]);
});

const RING_OUTPUTS = [
  { key: "b".repeat(64), txid: "c".repeat(64), height: 500, unlocked: true },
  { key: "d".repeat(64), txid: "e".repeat(64), height: 501, unlocked: true },
];

function transactionHarness({ blockHeight = TX.block_height, inPool = false, outputs, ringOutputs = RING_OUTPUTS,
  txOverrides = {}, infoOverrides = {}, blockOverrides = {}, headerOverrides = {} } = {}) {
  const calls = [];
  const info = gate();
  const ring = gate();
  const source = "https://chosen.example.test";
  const { workerFetch } = productionFunctions({
    rpcFetch: async (path) => {
      calls.push(path);
      assert.equal(path, "/get_transactions");
      return { node: source, data: { status: "OK", txs: [{ ...TX, block_height: blockHeight, in_pool: inPool,
        ...(outputs ? { as_json: JSON.stringify({ ...JSON.parse(TX.as_json), vout: outputs }) } : {}),
        ...txOverrides,
      }] } };
    },
    rpcFetchNode: async (node, path, init) => {
      calls.push(path);
      assert.equal(node, source);
      if (path === "/get_info") {
        await info.promise;
        return { node, data: { status: "OK", untrusted: false, nettype: "mainnet", mainnet: true, height: 1_001,
          top_block_hash: header(1_000).hash, ...infoOverrides } };
      }
      if (path === "/json_rpc") {
        const { method, params } = JSON.parse(init.body);
        assert.equal(method, "get_block");
        assert.equal(params.height, blockHeight);
        return { node, data: { result: { status: "OK", untrusted: false, block_header: { ...header(blockHeight, true), ...headerOverrides },
          json: JSON.stringify({ tx_hashes: [HASH] }), ...blockOverrides } } };
      }
      assert.equal(path, "/get_outs");
      await ring.promise;
      return { node, data: { outs: ringOutputs } };
    },
  });
  return { calls, info, ring, run: () => workerFetch(new Request(`https://example.test/api/transaction?hash=${HASH}`), {}, {}) };
}

test("transaction confirmation and ring reads overlap and preserve all resolved details", async () => {
  const harness = transactionHarness();
  const pending = harness.run();
  await flush();
  assert.deepEqual(harness.calls, ["/get_transactions", "/get_info", "/json_rpc", "/get_outs"]);
  harness.ring.resolve();
  harness.info.resolve();
  const response = await pending;
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.confirmations, 2);
  assert.equal(data.tipHeight, 1_000);
  assert.equal(data.tipHash, header(1_000).hash);
  assert.equal(data.blockHash, header(999).hash);
  assert.equal(data.fee, 17);
  assert.equal(data.txType, "transfer");
  assert.equal(data.size, 321);
  assert.deepEqual(data.inputs, [{
    index: 0, type: "key", keyImage: "image", amount: 0, ringSize: 2, keyOffsets: [2, 5],
    ringMembers: [
      { index: 2, outputKey: "b".repeat(64), transactionHash: "c".repeat(64), blockHeight: 500, unlocked: true },
      { index: 5, outputKey: "d".repeat(64), transactionHash: "e".repeat(64), blockHeight: 501, unlocked: true },
    ],
  }]);
  assert.deepEqual(data.outputs, [{ index: 0, key: "output", globalIndex: 12, unlockHeight: 0, confidential: true }]);

  for (const historical of [false, true]) {
    const snapshot = await chainHarness({ historical }).run();
    const listed = snapshot.transactions[0];
    const selected = transactionHarness({ blockHeight: listed.block });
    const selectedResponse = selected.run();
    selected.ring.resolve();
    selected.info.resolve();
    const selectedData = await (await selectedResponse).json();
    assert.equal(selectedData.confirmations, listed.confirmations, "Transaction Details must agree with the same chain snapshot's list");
    if (!historical) assert.equal(selectedData.confirmations, 1, "A transaction in the latest block has one confirmation");
    else assert.equal(selectedData.confirmations, 161, "Historical confirmation counts include the containing block exactly once");
  }
  const pool = transactionHarness({ inPool: true, blockHeight: 2 ** 64, txOverrides: { block_timestamp: 2 ** 64 } });
  const poolResponse = pool.run();
  pool.ring.resolve();
  pool.info.resolve();
  const pooled = await (await poolResponse).json();
  assert.equal(pooled.confirmations, 0, "Pool transactions remain unconfirmed");
  assert.equal(pooled.blockHeight, null);
  assert.equal(pooled.timestamp, null);
  assert.deepEqual(pool.calls, ["/get_transactions", "/get_outs"]);
});

test("a transaction must be present in the requested block on the same mainnet branch", async () => {
  for (const options of [
    { txOverrides: { tx_hash: "1".repeat(64) } },
    { blockHeight: 1_001 },
    { infoOverrides: { untrusted: true } },
    { blockHeight: 1_000, infoOverrides: { top_block_hash: "f".repeat(64) } },
    { blockOverrides: { untrusted: true } },
    { blockOverrides: { tx_hashes: ["1".repeat(64)] } },
    { blockOverrides: { tx_hashes: [HASH], json: JSON.stringify({ tx_hashes: ["1".repeat(64)] }) } },
    { headerOverrides: { num_txes: 2 }, blockOverrides: { tx_hashes: [HASH, HASH], json: "{}" } },
    { blockOverrides: { json: "{}" } },
    { headerOverrides: { orphan_status: true } },
    { headerOverrides: { height: 998 } },
    { headerOverrides: { depth: 2 } },
  ]) {
    const harness = transactionHarness(options);
    const pending = harness.run();
    harness.info.resolve();
    harness.ring.resolve();
    const response = await pending;
    assert.equal(response.status, 502, JSON.stringify(options));
    assert.equal((await response.json()).confirmations, undefined);
  }
});

test("a block reward transaction is checked against the miner hash", async () => {
  for (const minerHash of [HASH, "f".repeat(64)]) {
    const harness = transactionHarness({
      txOverrides: { as_json: JSON.stringify({ vin: [{ gen: { height: 999 } }] }) },
      blockOverrides: { miner_tx_hash: minerHash, tx_hashes: [] }, headerOverrides: { num_txes: 0 },
    });
    const pending = harness.run();
    harness.info.resolve();
    const response = await pending;
    assert.equal(response.status, minerHash === HASH ? 200 : 502);
    assert.equal((await response.json()).confirmations, minerHash === HASH ? 2 : undefined);
  }
});

test("optional ring failure preserves absolute indices and verified transaction values", async () => {
  const harness = transactionHarness();
  const pending = harness.run();
  await flush();
  harness.ring.reject(new Error("get_outs disabled"));
  harness.info.resolve();
  const response = await pending;
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.confirmations, 2);
  assert.equal(data.fee, 17);
  assert.deepEqual(data.inputs[0].keyOffsets, [2, 5]);
  assert.deepEqual(data.inputs[0].ringMembers, []);
});

test("transaction details preserve public output amounts without inventing confidential or missing values", async () => {
  const harness = transactionHarness({ outputs: [
    { amount: 123000000001, target: { key: "public" } },
    { amount: 0, target: { key: "confidential" } },
    { target: { key: "missing" } },
    { amount: -1, target: { key: "invalid" } },
  ] });
  const pending = harness.run();
  harness.ring.resolve();
  harness.info.resolve();
  const response = await pending;
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.outputs[0].amount, 123000000001);
  assert.equal(data.outputs[0].confidential, false);
  assert.equal(data.outputs[1].confidential, true);
  assert.equal("amount" in data.outputs[1], false);
  for (const output of data.outputs.slice(2)) {
    assert.equal(output.confidential, false);
    assert.equal("amount" in output, false);
  }
});

test("partial or invalid ring responses retain indices without fabricating member records", async () => {
  const invalid = [
    null, [], RING_OUTPUTS.slice(0, 1), [...RING_OUTPUTS, RING_OUTPUTS[0]],
    [RING_OUTPUTS[0], null],
    ...[{ key: "" }, { txid: "bad" }, { height: undefined }, { height: -1 }, { height: 1.5 }, { unlocked: undefined }, { unlocked: "false" }]
      .map((patch) => [RING_OUTPUTS[0], { ...RING_OUTPUTS[1], ...patch }]),
  ];
  for (const ringOutputs of invalid) {
    const harness = transactionHarness({ ringOutputs });
    const pending = harness.run();
    harness.ring.resolve();
    harness.info.resolve();
    const response = await pending;
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.confirmations, 2);
    assert.equal(data.fee, 17);
    assert.deepEqual(data.inputs[0].keyOffsets, [2, 5]);
    assert.deepEqual(data.inputs[0].ringMembers, []);
  }

  const valid = transactionHarness({ ringOutputs: [
    { ...RING_OUTPUTS[0], height: 0, unlocked: false }, RING_OUTPUTS[1],
  ] });
  const pending = valid.run();
  valid.ring.resolve();
  valid.info.resolve();
  const data = await (await pending).json();
  assert.equal(data.inputs[0].ringMembers[0].blockHeight, 0);
  assert.equal(data.inputs[0].ringMembers[0].unlocked, false);
});

test("required confirmation read failure still fails the transaction response", async () => {
  const harness = transactionHarness();
  const pending = harness.run();
  await flush();
  harness.info.reject(new Error("Info unavailable"));
  harness.ring.resolve();
  const response = await pending;
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "Info unavailable" });
});
