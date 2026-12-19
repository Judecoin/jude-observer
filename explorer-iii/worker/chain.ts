import { EXPLORER_PAGE_SIZE, JUDECOIN_EMISSION_API } from "./constants";
import { cachedRpcFetchNode, cachedRpcResult, hedgedRpcSource, jsonRpcNode, rpcFetchNode, trustedMainnetInfo, verifiedTip } from "./rpc";
import type { RpcEmission, RpcInfo, RpcHeader } from "./rpc-types";
import { chainHeaders, chainMinerHash, chainTransactionRecords, chainBlockDetails, resolveHeaderHashes } from "./chain-details";
import { availableChainTransactionDetails } from "./transactions";
import { explorerPageSize } from "./pagination";
import { json } from "./responses";
import { forkNetworkSnapshot } from "./fork-network";

function chainHeaderSnapshot(
  blockPage: number, transactionPage: number, blockPageSize: number, transactionPageSize: number,
  overviewOnly: boolean, minimumHeight?: number,
) {
  const key = ["chain:headers", blockPage, transactionPage, blockPageSize, transactionPageSize, overviewOnly, minimumHeight].join(":");
  return cachedRpcResult(key, () => hedgedRpcSource(async (node, signal) => {
    const { data: info } = await rpcFetchNode<RpcInfo>(node, "/get_info", { signal }, 4_500);
    if (!trustedMainnetInfo(info)) throw new Error("A synchronized Judecoin mainnet node is unavailable");
    const topHeight = info.height - 1;
    if (minimumHeight !== undefined && topHeight < minimumHeight) {
      throw new Error("Judecoin chain snapshot has not reached the requested tip");
    }

    const transactionScanSize = Math.max(160, transactionPageSize * 32);
    const blockEnd = Math.max(0, topHeight - blockPage * blockPageSize);
    const blockStart = Math.max(0, blockEnd - blockPageSize + 1);
    const end = overviewOnly ? blockEnd : Math.max(0, topHeight - transactionPage * transactionScanSize);
    const start = overviewOnly ? blockStart : Math.max(0, end - transactionScanSize + 1);
    const reuseRange = blockStart >= start && blockEnd <= end;
    async function range(first: number, last: number, transactions = true) {
      const { data } = await jsonRpcNode(node, signal, "get_block_headers_range", {
        start_height: first, end_height: last, fill_pow_hash: false,
        ...(transactions ? { get_tx_hashes: true } : {}),
      }, 6_000);
      const result = data?.result;
      if (result?.status !== "OK" || data.untrusted || result.untrusted !== false) throw new Error("Unverified chain header range");
      return chainHeaders(result.headers, first, last);
    }
    const [headers, separateBlocks, separateTip] = await Promise.all([
      range(start, end),
      reuseRange ? null : range(blockStart, blockEnd),
      end === topHeight || blockEnd === topHeight ? null : range(topHeight, topHeight, false),
    ]);
    const blockHeaders = separateBlocks ?? headers.slice(blockStart - start, blockEnd - start + 1);
    const tipHeader = separateTip?.[0] ?? (end === topHeight ? headers.at(-1) : blockHeaders.at(-1));
    if (!verifiedTip(info, tipHeader)) throw new Error("Inconsistent or stale Judecoin chain tip");
    if (separateBlocks) {
      for (const block of separateBlocks) {
        const overlap = headers[block.height - start];
        if (overlap && block.hash.toLowerCase() !== overlap.hash.toLowerCase()) {
          throw new Error("Judecoin chain changed during header scan");
        }
      }
    }
    return { node, data: { info, headers, blockHeaders, tipHeader, topHeight, transactionScanSize } };
  }));
}

async function chainSnapshot(
  blockPage = 0,
  transactionPage = 0,
  quorumPage = 0,
  blockPageSize = EXPLORER_PAGE_SIZE,
  transactionPageSize = EXPLORER_PAGE_SIZE,
  quorumPageSize = EXPLORER_PAGE_SIZE,
  overviewOnly = false,
  minimumHeight?: number,
) {

  const emissionSnapshotPromise = overviewOnly ? Promise.resolve(null)
    : cachedRpcFetchNode<RpcEmission>(JUDECOIN_EMISSION_API, "", undefined, 2_500).catch(() => null);
  const { node, data: { info, headers, blockHeaders, tipHeader, topHeight, transactionScanSize } } =
    await chainHeaderSnapshot(blockPage, transactionPage, blockPageSize, transactionPageSize, overviewOnly, minimumHeight);
  const selected: RpcHeader[] = [];
  let count = 0;
  if (!overviewOnly) {
    for (let i = headers.length - 1; i >= 0 && count < transactionPageSize; i--) {
      if (headers[i].num_txes === 0) continue;
      selected.push(headers[i]);
      count += headers[i].num_txes;
    }
  }
  const displayed = [...blockHeaders].reverse().slice(0, blockPageSize);
  const resolved = overviewOnly ? displayed : await resolveHeaderHashes([...selected, ...displayed]);
  const latestBlockHeaders = resolved.slice(selected.length);
  const transactionBlocks = resolved.slice(0, selected.length);
  const firstMissing = transactionBlocks.findIndex((header) => !header.tx_hashes);
  if (firstMissing >= 0) transactionBlocks.length = firstMissing;
  const transactionGroups = transactionBlocks.map((header) => {
    return (Array.isArray(header.tx_hashes) ? header.tx_hashes : []).map((hash: string) => ({
      hash,
      block: header.height,
      timestamp: header.timestamp,
      size: null,
      confirmations: topHeight - header.height + 1,
    }));
  });

  const transactionBase = transactionGroups.flat().slice(0, transactionPageSize);
  const requestedTxHashes = [...new Set([
    ...transactionBase.map((transaction) => transaction.hash),
    ...latestBlockHeaders.flatMap((header) => Array.isArray(header.tx_hashes) ? header.tx_hashes : []),
  ])];
  const minerHashes = latestBlockHeaders.map(chainMinerHash).filter((hash): hash is string => hash !== null);
  const transactionDetailsPromise = overviewOnly ? Promise.resolve([])
    : chainTransactionRecords([...requestedTxHashes, ...minerHashes]);
  const decodableHeaders = overviewOnly ? [] : latestBlockHeaders.filter((header) => !header.num_txes || header.tx_hashes);
  const legacyHeaders = decodableHeaders.filter((header) => !chainMinerHash(header));
  const legacyDetailsPromise = chainBlockDetails(legacyHeaders, []);
  const [emissionResponse, records, legacyDetails] = await Promise.all([
    emissionSnapshotPromise, transactionDetailsPromise, legacyDetailsPromise,
  ]);
  const modernHeaders = decodableHeaders.filter((header) => chainMinerHash(header));
  const modernDetails = await chainBlockDetails(modernHeaders, records);
  const detailsByHash = new Map([
    ...legacyHeaders.map((header, index) => [header.hash, legacyDetails[index]] as const),
    ...modernHeaders.map((header, index) => [header.hash, modernDetails[index]] as const),
  ]);
  const latestBlockDetails = overviewOnly ? [] : latestBlockHeaders.map((header) => detailsByHash.get(header.hash) ?? null);
  if (!verifiedTip(info, tipHeader)) throw new Error("Live chain tip is stale");
  const latestBlockTimestamp = Number(tipHeader.timestamp);
  const latestBlockAgeSeconds = latestBlockTimestamp > 0 ? Math.max(0, Math.floor(Date.now() / 1000) - latestBlockTimestamp) : Number.MAX_SAFE_INTEGER;
  const targetSeconds = Math.max(1, Number(info.target || 180));
  const quorumSnapshot = {
    live: false, fetchedAt: new Date().toISOString(), height: topHeight,
    source: "Judecoin mainnet quorum data", type: "Service Node testing", quorumType: 0,
    trusted: false, page: quorumPage, pageSize: quorumPageSize, hasOlder: true, truncated: false, records: [], unavailable: ["Checkpoint", "Blink", "Pulse"],
  };
  const emissionRecord = emissionResponse?.data?.status === "success" ? emissionResponse.data?.data : null;
  const minedSupply = emissionRecord?.coinbase ?? 0;
  const supplyHeight = emissionRecord?.blk_no ?? -1;
  const hasCurrentMinedSupply = !emissionResponse?.data.untrusted && Number.isInteger(minedSupply)
    && minedSupply > 0
    && Number.isSafeInteger(supplyHeight) && supplyHeight > 0
    && supplyHeight <= topHeight && topHeight - supplyHeight <= 5;
  const expectedHeights = new Map<string, number>();
  for (const header of [...headers, ...transactionBlocks, ...latestBlockHeaders]) {
    for (const hash of header.tx_hashes ?? []) {
      const key = hash.toLowerCase();
      if (expectedHeights.has(key) && expectedHeights.get(key) !== header.height) throw new Error("Ambiguous transaction inclusion");
      expectedHeights.set(key, header.height);
    }
  }
  const transactionDetails = availableChainTransactionDetails(
    requestedTxHashes,
    records,
  );
  for (const record of records) {
    const hash = String(record.tx_hash).toLowerCase();
    if (record.in_pool === true || expectedHeights.get(hash) !== record.block_height) transactionDetails.delete(hash);
  }
  const pendingDetails = overviewOnly || firstMissing >= 0
    || latestBlockDetails.length !== latestBlockHeaders.length
    || latestBlockDetails.some((block) => block == null)
    || requestedTxHashes.some((hash) => !transactionDetails.has(hash.toLowerCase()));
  const fetchedAt = new Date().toISOString();
  const hardFork = Number(tipHeader.major_version);
  const fork = await forkNetworkSnapshot(topHeight, hardFork, targetSeconds, fetchedAt);

  return {
    live: true,
    ...(pendingDetails ? { pendingDetails: true } : {}),
    ...(overviewOnly ? { headerOnly: true } : {}),
    source: "Judecoin mainnet",
    node: new URL(node).hostname,
    fetchedAt,
    network: {
      height: topHeight,
      topHash: tipHeader.hash.toLowerCase(),
      difficulty: Number(info.difficulty || tipHeader.difficulty),
      targetSeconds,
      targetVerified: Number.isInteger(info.target) && Number(info.target) > 0,
      hashrate: hardFork >= 17 || topHeight >= 882_300 ? null : Number(info.difficulty || tipHeader.difficulty) / targetSeconds,
      hardFork,
      protocol: String(info.version || tipHeader.major_version),
      fork,
      txPoolSize: Number(info.tx_pool_size || 0),
      blockSizeMedian: Number(info.block_weight_median || info.block_size_median || 0),
      blockSizeLimit: Number(info.block_weight_limit || info.block_size_limit || 0),
      coinbase: null,
      fees: null,
      minedSupply: hasCurrentMinedSupply ? minedSupply : null,
      supplyHeight: hasCurrentMinedSupply ? supplyHeight : null,
      supplySource: hasCurrentMinedSupply ? "Judecoin emission index API" : null,
      latestBlockTimestamp,
      latestBlockAgeSeconds,
      synced: latestBlockAgeSeconds <= Math.max(900, targetSeconds * 5),
    },
    transactionPool: {
      available: false,
      count: 0,
      totalBytes: 0,
      transactions: [],
    },
    pagination: { blockPage, transactionPage, pageSize: blockPageSize, transactionScanSize },
    blocks: latestBlockHeaders.map((header, index) => {
      const parsed = latestBlockDetails[index];
      const blockTransactionHashes = Array.isArray(parsed?.tx_hashes) ? parsed.tx_hashes : [];
      const complete = parsed != null && blockTransactionHashes.every(
        (hash: string) => transactionDetails.has(String(hash).toLowerCase()),
      );
      if (!complete) return {
        height: header.height,
        timestamp: header.timestamp,
        hash: header.hash,
        txs: header.num_txes,
        size: header.block_size,
        difficulty: header.difficulty,
        fee: null,
        reward: null,
        inputs: null,
        outputs: null,
      };
      const minerInputs = Array.isArray(parsed.miner_tx?.vin) && parsed.miner_tx.vin.some((input) => input?.gen) ? 0 : (parsed.miner_tx?.vin?.length || 0);
      const minerOutputs = parsed.miner_tx?.vout?.length || 0;
      const regularTransactions = blockTransactionHashes.map(
        (hash: string) => transactionDetails.get(String(hash).toLowerCase()),
      ).filter(Boolean) as Array<{ fee: number; inputs: number; outputs: number }>;
      const blockFee = regularTransactions.reduce((sum, transaction) => sum + transaction.fee, 0);
      return {
      height: header.height,
      timestamp: header.timestamp,
      hash: header.hash,
      txs: header.num_txes,
      size: header.block_size,
      difficulty: header.difficulty,
      fee: blockFee,
      reward: Math.max(0, Number(header.reward || 0) - blockFee),
      inputs: minerInputs + regularTransactions.reduce((sum, transaction) => sum + transaction.inputs, 0),
      outputs: minerOutputs + regularTransactions.reduce((sum, transaction) => sum + transaction.outputs, 0),
    }; }),
    transactions: transactionBase.map((transaction) => {
      const details = transactionDetails.get(transaction.hash.toLowerCase());
      if (!details) return null;
      return { ...transaction, txType: details.txType, size: details.size, fee: details.fee, reward: 0, inputs: details.inputs, outputs: details.outputs };
    }).filter((transaction) => transaction !== null),
    serviceNodesHeight: null,
    serviceNodes: null,
    quorums: quorumSnapshot,
  };
}

export async function createChainResponse(url: URL) {
  try {
    const blockPage = Math.min(10000, Math.max(0, Number.parseInt(url.searchParams.get("blockPage") || "0", 10) || 0));
    const transactionPage = Math.min(10000, Math.max(0, Number.parseInt(url.searchParams.get("transactionPage") || "0", 10) || 0));
    const quorumPage = Math.min(10000, Math.max(0, Number.parseInt(url.searchParams.get("quorumPage") || "0", 10) || 0));
    const blockPageSize = explorerPageSize(url.searchParams.get("blockPageSize"));
    const transactionPageSize = explorerPageSize(url.searchParams.get("transactionPageSize"));
    const quorumPageSize = explorerPageSize(url.searchParams.get("quorumPageSize"));
    const requestedTip = Number.parseInt(url.searchParams.get("tip") || "", 10);
    const snapshot = await chainSnapshot(
      blockPage, transactionPage, quorumPage,
      blockPageSize, transactionPageSize, quorumPageSize,
      url.searchParams.get("overview") === "1",
      Number.isInteger(requestedTip) && requestedTip >= 0 ? requestedTip : undefined,
    );
    if (Number.isInteger(requestedTip) && requestedTip >= 0 && snapshot.network.height < requestedTip) {
      throw new Error("Judecoin chain snapshot has not reached the requested tip");
    }
    return json(snapshot);
  } catch (error) {
    return json({ live: false, error: error instanceof Error ? error.message : "Network data unavailable" }, 503);
  }
}
