import {
  CHAIN_CACHE_TTL_SECONDS,
  CHAIN_CACHE_CREATED_HEADER,
  CHAIN_CACHE_FRESH_MS,
  CHAIN_CACHE_STALE_MS,
} from "./constants";
import { explorerPageSize } from "./pagination";
import type { EdgeCache, ExecutionContext } from "./runtime-types";
import { createChainResponse } from "./chain";
import { noStoreResponse } from "./responses";
import { boundedCacheOperation, bufferCacheResponse, restoreCacheResponse, type BufferedCacheResponse } from "./cache-io";

function storedChainResponse(response: Response) {
  const headers = new Headers(response.headers);
  headers.set("cache-control", `public, max-age=0, s-maxage=${CHAIN_CACHE_TTL_SECONDS}`);
  headers.set(CHAIN_CACHE_CREATED_HEADER, String(Date.now()));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function chainCacheKey(request: Request, url: URL) {
  const cacheUrl = new URL(request.url);
  cacheUrl.search = "";
  for (const name of ["blockPage", "transactionPage", "quorumPage"]) {
    const value = Math.min(10000, Math.max(0, Number.parseInt(url.searchParams.get(name) || "0", 10) || 0));
    cacheUrl.searchParams.set(name, String(value));
  }
  for (const name of ["blockPageSize", "transactionPageSize", "quorumPageSize"]) {
    cacheUrl.searchParams.set(name, String(explorerPageSize(url.searchParams.get(name))));
  }
  if (url.searchParams.get("overview") === "1") cacheUrl.searchParams.set("overview", "1");
  return new Request(cacheUrl, { method: "GET" });
}

const pendingChainRefreshes = new WeakMap<EdgeCache, Map<string, Promise<BufferedCacheResponse>>>();

async function writeChainCache(cache: EdgeCache, cacheKey: Request, url: URL) {
  const response = await createChainResponse(url);
  if (!response.ok) return response;
  const stored = storedChainResponse(response);
  try {
    const [next, current] = await boundedCacheOperation(() => Promise.all([
      stored.clone().json() as Promise<{ network?: { height?: number }; pendingDetails?: boolean }>,
      cache.match(cacheKey),
    ]));
    if (current) {
      const previous = await boundedCacheOperation(() => current.clone().json()) as { network?: { height?: number }; pendingDetails?: boolean };
      if (Number.isInteger(previous.network?.height)
        && (Number(previous.network?.height) > Number(next.network?.height)
          || (previous.network?.height === next.network?.height && !previous.pendingDetails && next.pendingDetails))) {
        return noStoreResponse(current);
      }
    }
    await boundedCacheOperation(() => cache.put(cacheKey, stored.clone()));
  } catch (cacheError) { void cacheError; }
  return noStoreResponse(stored);
}

async function refreshChainCache(cache: EdgeCache, cacheKey: Request, url: URL) {
  let pendingForCache = pendingChainRefreshes.get(cache);
  if (!pendingForCache) {
    pendingForCache = new Map();
    pendingChainRefreshes.set(cache, pendingForCache);
  }
  const requestedTip = Number.parseInt(url.searchParams.get("tip") || "", 10);

  const pendingKey = `${cacheKey.url}|${Number.isInteger(requestedTip) && requestedTip >= 0 ? requestedTip : "any"}`;
  let pending = pendingForCache.get(pendingKey);
  if (!pending) {
    pending = writeChainCache(cache, cacheKey, url).then(bufferCacheResponse).finally(() => pendingForCache.delete(pendingKey));
    pendingForCache.set(pendingKey, pending);
  }
  return restoreCacheResponse(await pending);
}

export async function cachedChainResponse(request: Request, url: URL, ctx: ExecutionContext) {
  const cache = (globalThis as unknown as { caches?: { default?: EdgeCache } }).caches?.default;
  if (!cache) return createChainResponse(url);

  const cacheKey = chainCacheKey(request, url);
  let cached: Response | undefined;
  try {
    cached = await boundedCacheOperation(() => cache.match(cacheKey));
    if (cached) cached = restoreCacheResponse(await bufferCacheResponse(cached));
  } catch {
    return createChainResponse(url);
  }

  if (cached) {
    const createdAt = Number(cached.headers.get(CHAIN_CACHE_CREATED_HEADER) || 0);
    const age = Math.max(0, Date.now() - createdAt);
    const requestedTip = Number.parseInt(url.searchParams.get("tip") || "", 10);
    const snapshot = await boundedCacheOperation(() => cached!.clone().json()).catch(() => null) as { network?: { height?: number }; pendingDetails?: boolean; headerOnly?: boolean } | null;
    if (!snapshot) cached = undefined;
    let reachesMinimumHeight = true;
    if (Number.isInteger(requestedTip) && requestedTip >= 0) {
      reachesMinimumHeight = Number.isInteger(snapshot?.network?.height)
        && Number(snapshot?.network?.height) >= requestedTip;
    }
    if (cached && createdAt > 0 && age <= CHAIN_CACHE_FRESH_MS && reachesMinimumHeight) return noStoreResponse(cached);
    const incompleteFullSnapshot = url.searchParams.get("overview") !== "1"
      && (snapshot?.pendingDetails === true || snapshot?.headerOnly === true);
    if (cached && createdAt > 0 && age <= CHAIN_CACHE_STALE_MS && reachesMinimumHeight && !incompleteFullSnapshot) {
      ctx.waitUntil(refreshChainCache(cache, cacheKey, url).then(() => undefined).catch(() => undefined));
      return noStoreResponse(cached);
    }
  }
  const refreshed = await refreshChainCache(cache, cacheKey, url);
  return refreshed.ok || !cached ? refreshed : noStoreResponse(cached);
}
