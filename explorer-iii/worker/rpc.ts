import type { RpcInfo, RpcHeader, RpcStatus, RpcResult, RpcMethods, RpcEnvelope } from "./rpc-types";
import { JUDECOIN_EMISSION_API, JUDECOIN_RPC_NODES, RPC_CACHE_MAX_ENTRIES, RPC_CACHE_TTL_MS, RPC_FAILOVER_DELAY_MS } from "./constants";

export async function rpcFetchNode<T extends RpcStatus = RpcStatus>(node: string, path: string, init?: RequestInit, timeoutOverrideMs?: number): Promise<RpcResult<T>> {
  const controller = new AbortController();
  const body = typeof init?.body === "string" ? init.body : "";

  const timeoutMs = timeoutOverrideMs
    ?? (path === "/json_rpc" && body.includes('"method":"get_service_nodes"') ? 35_000 : 15_000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const parentSignal = init?.signal;
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  try {
    controller.signal.throwIfAborted();
    const response = await fetch(`${node}${path}`, {
      ...init,
      signal: controller.signal,
      headers: { "content-type": "application/json", ...(init?.headers || {}) },
    });
    if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
    const data = await response.json() as T;
    if (data?.error) throw new Error(data.error.message || "RPC error");
    const expectedStatus = node === JUDECOIN_EMISSION_API ? "success" : "OK";
    if (data?.status && data.status !== expectedStatus) throw new Error(`RPC status: ${data.status}`);
    if (data?.result?.status && data.result.status !== "OK") throw new Error(`RPC status: ${data.result.status}`);
    return { node, data };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", abortFromParent);
  }
}

export const rpcNodePreference: { current: string | null } = { current: null };

export async function firstValidRpcSource<T>(load: (node: string, signal: AbortSignal) => Promise<RpcResult<T>>): Promise<RpcResult<T>> {
  const controllers = JUDECOIN_RPC_NODES.map(() => new AbortController());
  try {
    return await Promise.any(JUDECOIN_RPC_NODES.map(async (node, index) => {
      const controller = controllers[index];
      try {
        return await load(node, controller.signal);
      } finally {
        controller.abort();
      }
    }));
  } finally {
    controllers.forEach((controller) => controller.abort());
  }
}

export async function rpcFetch<T extends RpcStatus = RpcStatus>(path: string, init?: RequestInit): Promise<RpcResult<T>> {
  return hedgedRpcSource((node, signal) => rpcFetchNode<T>(node, path, { ...init, signal }), init?.signal);
}

export async function hedgedRpcSource<T>(
  load: (node: string, signal: AbortSignal) => Promise<RpcResult<T>>,
  parentSignal?: AbortSignal | null,
): Promise<RpcResult<T>> {
  const nodes = rpcNodePreference.current
    ? [rpcNodePreference.current, ...JUDECOIN_RPC_NODES.filter((node) => node !== rpcNodePreference.current)]
    : [...JUDECOIN_RPC_NODES];
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    controller.signal.throwIfAborted();
    return await new Promise<RpcResult<T>>((resolve, reject) => {
      let nextNode = 0;
      let inFlight = 0;
      let settled = false;
      let lastError: unknown;
      const startNext = () => {
        if (settled || controller.signal.aborted || nextNode >= nodes.length) return;
        clearTimeout(hedgeTimer);
        const node = nodes[nextNode++];
        inFlight += 1;
        if (nextNode < nodes.length) hedgeTimer = setTimeout(startNext, RPC_FAILOVER_DELAY_MS);
        const attempt = new AbortController();
        const cancel = () => attempt.abort(controller.signal.reason);
        controller.signal.addEventListener("abort", cancel, { once: true });
        const run = async () => {
          try {
            return await load(node, attempt.signal);
          } finally {
            controller.signal.removeEventListener("abort", cancel);
            attempt.abort();
          }
        };
        void run().then((result) => {
          if (settled) return;
          settled = true;
          rpcNodePreference.current = node;
          resolve(result);
        }).catch((error) => {
          inFlight -= 1;
          lastError = error;
          if (settled) return;
          if (controller.signal.aborted || (nextNode >= nodes.length && inFlight === 0)) {
            settled = true;
            reject(lastError instanceof Error ? lastError : new Error("No synchronized Judecoin data source is reachable"));
          } else if (nextNode < nodes.length) {
            startNext();
          }
        });
      };
      startNext();
    });
  } finally {
    clearTimeout(hedgeTimer);
    parentSignal?.removeEventListener("abort", abortFromParent);
    controller.abort();
  }
}

export function trustedMainnetInfo(info: RpcInfo | undefined): info is RpcInfo & { top_block_hash: string } {
  return info?.status === "OK" && info.untrusted === false
    && info.mainnet === true && info.nettype === "mainnet"
    && [info.testnet, info.stagenet, info.busy_syncing, info.offline].every((flag) => flag === undefined || flag === false)
    && (info.synchronized === undefined || info.synchronized === true)
    && Number.isSafeInteger(info.height) && info.height > 0
    && (info.target_height === undefined || (Number.isSafeInteger(info.target_height)
      && info.target_height >= 0 && info.target_height <= info.height))
    && typeof info.top_block_hash === "string" && /^[a-f0-9]{64}$/i.test(info.top_block_hash)
    && !/^0+$/.test(info.top_block_hash);
}

export function verifiedTip(info: RpcInfo, header: RpcHeader | undefined): header is RpcHeader {
  const now = Math.floor(Date.now() / 1000);
  return trustedMainnetInfo(info) && header?.height === info.height - 1
    && typeof header.hash === "string" && header.hash.toLowerCase() === info.top_block_hash.toLowerCase()
    && (header.orphan_status === undefined || header.orphan_status === false)
    && Number.isSafeInteger(header.major_version) && header.major_version > 0
    && Number.isSafeInteger(header.timestamp) && header.timestamp >= now - 900 && header.timestamp <= now + 60;
}

export async function jsonRpcNode<M extends keyof RpcMethods>(
  node: string, signal: AbortSignal | undefined, method: M, params: Record<string, unknown> = {}, timeoutMs?: number,
) {
  return rpcFetchNode<RpcEnvelope<RpcMethods[M]>>(node, "/json_rpc", {
    signal, method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: "explorer-read-only", method, params }),
  }, timeoutMs);
}

export async function jsonRpc<M extends keyof RpcMethods>(method: M, params: Record<string, unknown> = {}) {
  return rpcFetch<RpcEnvelope<RpcMethods[M]>>("/json_rpc", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: "explorer-read-only", method, params }),
  });
}

type RpcCacheEntry = { value?: RpcResult; expiresAt: number; pending?: Promise<RpcResult> };

export const rpcResponseCache = new Map<string, RpcCacheEntry>();

export async function cachedRpcResult<T>(key: string, load: () => Promise<RpcResult<T>>): Promise<RpcResult<T>> {
  const now = Date.now();
  for (const [cachedKey, entry] of rpcResponseCache) {
    if (!entry.pending && entry.expiresAt <= now) rpcResponseCache.delete(cachedKey);
  }
  const cached = rpcResponseCache.get(key);
  if (cached?.value && cached.expiresAt > now) return cached.value as RpcResult<T>;
  if (cached?.pending) return cached.pending as Promise<RpcResult<T>>;
  while (rpcResponseCache.size >= RPC_CACHE_MAX_ENTRIES) {
    const oldestKey = [...rpcResponseCache].find(([, entry]) => !entry.pending)?.[0];
    if (oldestKey == null) throw new Error("RPC request capacity reached; retry shortly");
    rpcResponseCache.delete(oldestKey);
  }
  const pending: Promise<RpcResult<T>> = Promise.resolve().then(load).then((value) => {
    if (rpcResponseCache.get(key)?.pending !== pending) return value;
    rpcResponseCache.set(key, { value, expiresAt: Date.now() + RPC_CACHE_TTL_MS });
    return value;
  }).catch((error) => {
    if (rpcResponseCache.get(key)?.pending === pending) rpcResponseCache.delete(key);
    throw error;
  });
  rpcResponseCache.set(key, { expiresAt: 0, pending });
  return pending;
}

function requestCacheKey(scope: string, path: string, init?: RequestInit) {
  return `${scope}:${path}:${String(init?.method || "GET")}:${String(init?.body || "")}`;
}

export function cachedRpcFetch<T extends RpcStatus = RpcStatus>(path: string, init?: RequestInit) {
  return cachedRpcResult(requestCacheKey("any", path, init), () => rpcFetch<T>(path, init));
}

export function cachedRpcFetchNode<T extends RpcStatus = RpcStatus>(node: string, path: string, init?: RequestInit, timeoutOverrideMs?: number) {
  return cachedRpcResult(requestCacheKey(node, path, init), () => rpcFetchNode<T>(node, path, init, timeoutOverrideMs));
}

export function cachedJsonRpc<M extends keyof RpcMethods>(method: M, params: Record<string, unknown> = {}, timeoutMs?: number) {
  const init = {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: "explorer-read-only", method, params }),
  };
  return cachedRpcResult(requestCacheKey("any", "/json_rpc", init), () =>
    hedgedRpcSource((node, signal) => rpcFetchNode<RpcEnvelope<RpcMethods[M]>>(node, "/json_rpc", { ...init, signal }, timeoutMs)));
}
