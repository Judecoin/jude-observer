import { EXPLORER_RELEASE_VERSION } from "../app/explorer/constants";
import type { EdgeCache, ExecutionContext } from "./runtime-types";

const PAGE_TTL_SECONDS = 20;
const PAGE_CACHE_READ_MS = 250;
const PAGE_REFRESH_MS = 5_000;
const CREATED_HEADER = "x-judecoin-page-created-at";
type BufferedPage = {
  body: ArrayBuffer | null;
  status: number;
  statusText: string;
  headers: [string, string][];
};
const refreshes = new Map<string, Promise<BufferedPage>>();

function pageResponse(page: BufferedPage) {
  return new Response(page.body?.slice(0) ?? null, {
    status: page.status, statusText: page.statusText, headers: page.headers,
  });
}

function pageKey(request: Request): Request | null {
  const url = new URL(request.url);
  if (request.method !== "GET" || request.headers.has("rsc") || url.searchParams.has("_rsc")
    || /text\/x-component/i.test(request.headers.get("accept") ?? "")) return null;
  url.pathname = `/__explorer-pages/${EXPLORER_RELEASE_VERSION}${url.pathname}`;
  url.searchParams.sort();
  return new Request(url, { method: "GET" });
}

function publicPage(response: Response, status: "hit" | "miss") {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  headers.delete(CREATED_HEADER);
  headers.append("server-timing", `explorer-cache;desc="${status}"`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function cachedExplorerPage(request: Request, ctx: ExecutionContext,
  render: () => Promise<{ response: Response; cacheable: boolean }>): Promise<Response> {
  const key = pageKey(request);
  const cache = (globalThis as unknown as { caches?: { default?: EdgeCache } }).caches?.default;
  if (!key || !cache) return (await render()).response;

  const refresh = () => {
    const existing = refreshes.get(key.url);
    if (existing) return existing.then(pageResponse);

    let resolvePage!: (page: BufferedPage) => void;
    let rejectPage!: (error: unknown) => void;
    const pending = new Promise<BufferedPage>((resolve, reject) => {
      resolvePage = resolve;
      rejectPage = reject;
    });
    void pending.catch(() => undefined);
    if (refreshes.size < 64) refreshes.set(key.url, pending);
    const finish = () => { if (refreshes.get(key.url) === pending) refreshes.delete(key.url); };
    return render().then(({ response, cacheable }) => {
      const copy = response.clone();
      const hasBody = copy.body !== null;
      const materialize = copy.arrayBuffer().then((body) => {
        const page: BufferedPage = {
          body: hasBody ? body : null, status: copy.status, statusText: copy.statusText,
          headers: Array.from(copy.headers.entries()),
        };
        resolvePage(page);
        if (cacheable && page.status === 200 && copy.headers.get("content-type")?.includes("text/html")
          && !copy.headers.has("set-cookie")) {
          const headers = new Headers(page.headers);
          headers.set("cache-control", `public, max-age=${PAGE_TTL_SECONDS}`);
          headers.set(CREATED_HEADER, String(Date.now()));
          ctx.waitUntil((async () => cache.put(key, new Response(body.slice(0), { status: page.status, headers })))().catch(() => undefined));
        }
      }).catch(rejectPage).finally(finish);
      ctx.waitUntil(materialize);
      return response;
    }).catch((error: unknown) => {
      rejectPage(error);
      finish();
      throw error;
    });
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let cached: Response | undefined;
  try {
    cached = await Promise.race([
      (async () => cache.match(key))().catch(() => undefined),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), PAGE_CACHE_READ_MS); }),
    ]);
  } finally { clearTimeout(timer); }
  const created = Number(cached?.headers.get(CREATED_HEADER));
  const age = Date.now() - created;
  if (cached?.ok && created > 0 && age >= 0 && age < PAGE_TTL_SECONDS * 1000) {
    if (age >= PAGE_REFRESH_MS) ctx.waitUntil(refresh().then(() => undefined).catch(() => undefined));
    return publicPage(cached, "hit");
  }
  return publicPage(await refresh(), "miss");
}
