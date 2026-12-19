import { boundedCacheOperation } from "./cache-io";
import { JUDECOIN_EMISSION_API, JUDECOIN_RPC_NODES } from "./constants";
import { noStoreJson } from "./responses";
import { rpcFetchNode, trustedMainnetInfo } from "./rpc";
import type { RpcEmission, RpcEnvelope, RpcInfo } from "./rpc-types";
import type { EdgeCache, ExecutionContext } from "./runtime-types";

export type NetworkStats = {
  fetchedAt: string;
  height: number | null;
  topHash: string | null;
  window: {
    start: number; end: number; transactions: number; blocks: number; averageBlockSeconds: number | null;
  } | null;
  checkpoint: { height: number; hash: string; signatures: number } | null;
  immutableHeight: number | null;
  supply?: { height: number; coinbase: number } | null;
  sync: {
    state: "matched" | "lagging" | "conflict" | "partial" | "stale" | "unavailable";
    matched: number; responding: number; total: number;
  };
};

type StatsInfo = RpcInfo & { immutable_height?: number; immutable_block_hash?: string };
type Observation = { node: string; height: number; hash: string; info: StatsInfo };
type Sample = { height: number; hash: string; timestamp: number; transactions: number };
type HeaderRow = {
  height: number; hash: string; prev_hash: string; timestamp: number; num_txes: number; orphan_status?: boolean;
};
type CheckpointRow = {
  height: number; block_hash: string; type: string;
  signatures: Array<{ voter_index: number; signature?: string }>;
};

const STATS_TTL_MS = 20_000;
const DAY_SECONDS = 86_400;
const SAMPLE_LIMIT = 512;
const STATS_MAX_AGE_SECONDS = 900;
const statsHash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/i.test(s) && !/^0+$/.test(s);

async function observeSource(node: string, signal: AbortSignal): Promise<Observation | null> {
  const { data: info } = await rpcFetchNode<StatsInfo>(node, "/get_info", { signal }, 2_800);
  if (!trustedMainnetInfo(info)) return null;
  return { node, height: info.height - 1, hash: info.top_block_hash.toLowerCase(), info };
}

async function statsRpc<T>(node: string, method: string, params: object, signal: AbortSignal) {
  const { data } = await rpcFetchNode<RpcEnvelope<T & { status: string; untrusted?: boolean }>>(
    node, "/json_rpc", {
      method: "POST", signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: "explorer-network-stats", method, params }),
    }, 3_400,
  );
  if (data.untrusted === true || data.result?.status !== "OK" || data.result.untrusted === true) {
    throw new Error("Invalid statistics response");
  }
  return data.result;
}

let recentSamples: Sample[] = [];

async function readStatsHeaders(tip: Observation, signal: AbortSignal, tipOnly = false) {
  const retained = recentSamples;
  const last = retained[retained.length - 1];
  if (!tipOnly && last?.height === tip.height && last.hash === tip.hash) return retained;
  const canExtend = !tipOnly && last && last.height < tip.height && tip.height - last.height < SAMPLE_LIMIT;
  const start = tipOnly ? tip.height : canExtend ? last.height : Math.max(0, tip.height - SAMPLE_LIMIT + 1);
  const { headers, untrusted } = await statsRpc<{ headers: HeaderRow[] }>(tip.node, "get_block_headers_range", {
    start_height: start, end_height: tip.height, fill_pow_hash: false,
  }, signal);
  if (untrusted !== false || !Array.isArray(headers) || headers.length !== tip.height - start + 1) {
    throw new Error("Unverified or incomplete header range");
  }
  const samples: Sample[] = [];
  for (const header of headers) {
    const prev = samples[samples.length - 1];
    if (header?.height !== start + samples.length || (header.orphan_status !== undefined && header.orphan_status !== false)
      || !statsHash(header.hash)
      || !Number.isSafeInteger(header.timestamp) || header.timestamp <= 0
      || !Number.isSafeInteger(header.num_txes) || header.num_txes < 0
      || (prev && (!statsHash(header.prev_hash) || header.prev_hash.toLowerCase() !== prev.hash))) {
      throw new Error("Invalid header range");
    }
    samples.push({ height: header.height, hash: header.hash.toLowerCase(), timestamp: header.timestamp, transactions: header.num_txes });
  }
  if (samples[samples.length - 1].hash !== tip.hash) throw new Error("Header does not match observed tip");
  if (tipOnly) return samples;
  if (canExtend && samples[0].hash !== last.hash) {
    recentSamples = [];
    return readStatsHeaders(tip, signal);
  }
  recentSamples = canExtend ? [...retained.slice(0, -1), ...samples].slice(-SAMPLE_LIMIT) : samples;
  return recentSamples;
}

function activityWindow(samples: Sample[], end: number): NetworkStats["window"] {
  const start = end - DAY_SECONDS;
  if (!samples.length || samples[0].timestamp > start) return null;
  const inside = samples.filter((row) => row.timestamp > start && row.timestamp <= end);
  const transactions = inside.reduce((total, row) => total + row.transactions, 0);
  if (!Number.isSafeInteger(transactions) || !inside.length) return null;
  const interval = inside[inside.length - 1].timestamp - inside[0].timestamp;
  return {
    start, end, transactions, blocks: inside.length,
    averageBlockSeconds: inside.length > 1 && interval > 0 ? interval / (inside.length - 1) : null,
  };
}

function matchesSample(samples: Sample[], height: number | undefined, hash: unknown) {
  if (!statsHash(hash) || height == null || !Number.isSafeInteger(height) || height <= 0 || !samples.length) return false;
  return samples[height - samples[0].height]?.hash === hash.toLowerCase();
}

function signedCheckpoint(samples: Sample[], record?: CheckpointRow): NetworkStats["checkpoint"] {
  if (!record || record.type !== "ServiceNode" || !matchesSample(samples, record.height, record.block_hash)
    || !Array.isArray(record.signatures) || record.signatures.length === 0) return null;
  const voters = new Set<number>();
  const signatures = new Set<string>();
  for (const vote of record.signatures) {
    if (!Number.isSafeInteger(vote?.voter_index) || vote.voter_index < 0 || voters.has(vote.voter_index)) return null;
    if (vote.signature !== undefined) {
      if (typeof vote.signature !== "string" || !/^[a-f0-9]{128}$/i.test(vote.signature) || /^0+$/.test(vote.signature)
        || signatures.has(vote.signature.toLowerCase())) return null;
      signatures.add(vote.signature.toLowerCase());
    }
    voters.add(vote.voter_index);
  }
  return { height: record.height, hash: record.block_hash.toLowerCase(), signatures: voters.size };
}

function matchingSupply(data: RpcEmission | null, height: number): NetworkStats["supply"] {
  const amount = data?.data?.coinbase;
  const sourceHeight = data?.data?.blk_no;
  if (data?.status !== "success" || data.untrusted === true || amount == null || !Number.isInteger(amount) || amount <= 0
    || sourceHeight == null || !Number.isSafeInteger(sourceHeight) || sourceHeight <= 0
    || sourceHeight > height || height - sourceHeight > 5) return null;
  return { height: sourceHeight, coinbase: amount };
}

async function collectStats(signal: AbortSignal): Promise<NetworkStats> {
  const nodes = JUDECOIN_RPC_NODES;
  const supply = rpcFetchNode<RpcEmission>(JUDECOIN_EMISSION_API, "", { signal }, 2_500).then(r => r.data).catch(() => null);
  const results = await Promise.all(nodes.map(node => observeSource(node, signal).catch(() => null)));
  const sources = results.filter((entry): entry is Observation => !!entry).sort((a, b) => b.height - a.height);
  const stats: NetworkStats = {
    fetchedAt: new Date(Date.now()).toISOString(),
    height: null, topHash: null, checkpoint: null, immutableHeight: null, supply: null, window: null,
    sync: { state: "unavailable", matched: 0, responding: sources.length, total: nodes.length },
  };
  if (!sources.length) return stats;
  if (sources.some(a => sources.some(b => a.height === b.height && a.hash !== b.hash))) {
    stats.sync.state = "conflict";
    return stats;
  }
  const best = sources.filter(entry => entry.height === sources[0].height);
  const tip = best[0];
  const checkpoint = statsRpc<{ checkpoints: CheckpointRow[] }>(tip.node, "get_checkpoints", { count: 1 }, signal)
    .then(data => Array.isArray(data.checkpoints) ? data.checkpoints[0] : undefined).catch(() => undefined);
  const samples = await readStatsHeaders(tip, signal).catch(() =>
    readStatsHeaders(best[1] ?? tip, signal, true).catch(() => [] as Sample[]));
  if (!samples.length) return stats;
  if (sources.some(entry => entry.height >= samples[0].height && !matchesSample(samples, entry.height, entry.hash))) {
    stats.sync.state = "conflict";
    return stats;
  }
  const end = Math.floor(Date.now() / 1_000);
  const age = end - samples[samples.length - 1].timestamp;
  stats.height = tip.height;
  stats.topHash = tip.hash;
  if (age < 0 || age > STATS_MAX_AGE_SECONDS) {
    stats.sync.state = "stale";
    return stats;
  }
  stats.sync.matched = best.length;
  stats.sync.state = sources.length > best.length ? "lagging" : best.length === nodes.length ? "matched" : "partial";
  stats.window = activityWindow(samples, end);
  stats.checkpoint = signedCheckpoint(samples, await checkpoint);
  const immutable = tip.info.immutable_height;
  if (immutable != null && matchesSample(samples, immutable, tip.info.immutable_block_hash)) stats.immutableHeight = immutable;
  stats.supply = matchingSupply(await supply, tip.height);
  return stats;
}

let cachedStats: NetworkStats | null = null;
let pendingStats: Promise<NetworkStats> | null = null;

function currentStats(value: NetworkStats | null | undefined): value is NetworkStats {
  if (!value || typeof value.fetchedAt !== "string" || !value.sync || value.sync.total !== JUDECOIN_RPC_NODES.length) return false;
  const { state, matched, responding, total } = value.sync;
  if (!Number.isSafeInteger(matched) || !Number.isSafeInteger(responding)
    || matched < 0 || matched > responding || responding > total) return false;
  if (state === "matched" && matched !== total) return false;
  if (matched && (!statsHash(value.topHash) || value.height == null || !Number.isSafeInteger(value.height) || value.height <= 0)) return false;
  const age = Date.now() - Date.parse(value.fetchedAt);
  return age >= 0 && age < STATS_TTL_MS;
}

async function readOrRefreshStats(request: Request, ctx: ExecutionContext) {
  const cache = (globalThis as unknown as { caches?: { default?: EdgeCache } }).caches?.default;
  const key = new Request(new URL("/_internal/network-stats-v1", request.url));
  if (cache) {
    const hit = await boundedCacheOperation(async () => (await cache.match(key))?.json() as Promise<NetworkStats> | undefined)
      .catch(() => null);
    if (currentStats(hit)) return hit;
  }

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 8_000);
  try {
    const data = await collectStats(controller.signal);
    if (cache && data.sync.state !== "unavailable") {
      const stored = new Response(JSON.stringify(data), { headers: {
        "content-type": "application/json", "cache-control": "public, max-age=20",
      } });
      ctx.waitUntil(boundedCacheOperation(() => cache.put(key, stored)).catch(() => undefined));
    }
    return data;
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}

export async function networkStatsResponse(request: Request, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "GET") return noStoreJson({ error: "GET required" }, 405);
  if (!currentStats(cachedStats)) {
    pendingStats ??= readOrRefreshStats(request, ctx).finally(() => { pendingStats = null; });
    cachedStats = await pendingStats;
  }
  return noStoreJson(cachedStats, cachedStats.sync.state === "unavailable" ? 503 : 200);
}
