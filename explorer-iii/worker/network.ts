import { cachedRpcResult, hedgedRpcSource, jsonRpcNode, rpcFetchNode, verifiedTip } from "./rpc";
import type { RpcInfo } from "./rpc-types";
import { forkNetworkSnapshot } from "./fork-network";

export async function networkPreviewSnapshot() {
  const { node, data: { info, header } } = await cachedRpcResult("network:verified-tip", () => hedgedRpcSource(async (node, signal) => {
    const [infoResponse, headerResponse] = await Promise.all([
      rpcFetchNode<RpcInfo>(node, "/get_info", { signal }, 4_500),
      jsonRpcNode(node, signal, "get_last_block_header", { fill_pow_hash: false }, 4_500),
    ]);
    const info = infoResponse.data;
    const result = headerResponse.data?.result;
    const header = result?.block_header;
    if (result?.status !== "OK" || headerResponse.data.untrusted || result.untrusted !== false || !verifiedTip(info, header)) {
      throw new Error("Invalid or inconsistent Judecoin network tip");
    }
    return { node, data: { info, header } };
  }));
  if (!verifiedTip(info, header)) throw new Error("Live network tip is stale");
  const topHeight = header.height;
  const latestBlockTimestamp = Number(header.timestamp || 0);
  const targetSeconds = Math.max(1, Number(info.target || 180));
  const latestBlockAgeSeconds = latestBlockTimestamp > 0
    ? Math.max(0, Math.floor(Date.now() / 1000) - latestBlockTimestamp)
    : Number.MAX_SAFE_INTEGER;
  const difficulty = Number(info.difficulty || header.difficulty || 0);
  const fetchedAt = new Date().toISOString();
  const hardFork = Number(header.major_version);
  const fork = await forkNetworkSnapshot(topHeight, hardFork, targetSeconds, fetchedAt);

  return {
    live: true,
    source: "Judecoin mainnet",
    node: new URL(node).hostname,
    fetchedAt,
    network: {
      height: topHeight,
      topHash: header.hash.toLowerCase(),
      difficulty,
      targetSeconds,
      targetVerified: Number.isInteger(info.target) && Number(info.target) > 0,
      hashrate: hardFork >= 17 || topHeight >= 882_300 ? null : difficulty / targetSeconds,
      hardFork,
      protocol: String(info.version || header.major_version),
      fork,
      txPoolSize: Number(info.tx_pool_size || 0),
      blockSizeMedian: Number(info.block_weight_median || info.block_size_median || 0),
      blockSizeLimit: Number(info.block_weight_limit || info.block_size_limit || 0),
      coinbase: null,
      fees: null,
      minedSupply: null,
      supplyHeight: null,
      supplySource: null,
      latestBlockTimestamp,
      latestBlockAgeSeconds,
      synced: latestBlockAgeSeconds <= Math.max(900, targetSeconds * 5),
    },
  };
}
