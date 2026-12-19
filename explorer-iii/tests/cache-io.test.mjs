import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const never = () => new Promise(() => {});

async function harness(kind) {
  let now = 1_000_000, nextTimer = 0, produced = 0;
  const timers = new Map(), stored = new Map(), background = [];
  const cache = {
    async match(request) { return stored.get(request.url)?.clone(); },
    async put(request, response) { stored.set(request.url, response); },
  };
  const environment = {
    URL, URLSearchParams, Request, Response, Headers, Error,
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    caches: { default: cache },
    CHAIN_CACHE_TTL_SECONDS: 600, CHAIN_CACHE_CREATED_HEADER: "x-created",
    CHAIN_CACHE_FRESH_MS: 5000, CHAIN_CACHE_STALE_MS: 300000,
    explorerPageSize: (value) => Number(value || 5),
    createChainResponse: () => produce(),
  };
  const context = vm.createContext(environment);
  for (const file of ["cache-io", "responses", kind === "live" ? "live-cache" : "chain-cache"]) {
    const source = await readFile(new URL(`../worker/${file}.ts`, import.meta.url), "utf8");
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const program = ast.statements.filter((statement) => !ts.isImportDeclaration(statement))
      .map((statement) => statement.getText(ast).replace(/^export /, "")).join("\n");
    vm.runInContext(ts.transpileModule(program, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, context);
  }
  let producer = async () => Response.json(kind === "live" ? { height: 1000 } : { network: { height: 1000 } });
  const produce = () => { produced++; return producer(); };
  const ctx = { waitUntil(work) { background.push(work); } };
  return {
    cache, stored, timers, background,
    get produced() { return produced; },
    setProducer(next) { producer = next; },
    async advance(ms) {
      const until = now + ms;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].callback(); await settle();
      }
      now = until; await settle();
    },
    request() {
      const url = new URL(`https://explorer.test/api/${kind}`);
      return kind === "live" ? context.cachedLiveResponse(url, {
        path: "/api/live", freshMs: 5000, staleMs: 300000, ttlSeconds: 600, createdHeader: "x-created", minimumHeight: 1000,
      }, produce, ctx) : context.cachedChainResponse(new Request(url), url, ctx);
    },
    pendingValues() {
      const name = kind === "live" ? "pendingLiveRefreshes" : "pendingChainRefreshes";
      return vm.runInContext(`[...(${name}.get(caches.default)?.values() ?? [])]`, context);
    },
  };
}

for (const kind of ["live", "chain"]) {
  test(`${kind}: stalled cache lookup cannot prevent a healthy producer response`, async () => {
    const h = await harness(kind);
    h.cache.match = never;
    const pending = h.request();
    await settle();
    assert.equal(h.produced, 0);
    await h.advance(250);
    assert.equal((await pending).status, 200);
    assert.equal(h.produced, 1);
    assert.equal(h.timers.size, 0);
  });

  test(`${kind}: stalled cache write releases a ready response and pending slot`, async () => {
    const h = await harness(kind);
    h.cache.put = never;
    const pending = h.request();
    await settle(); await h.advance(250);
    assert.equal((await pending).status, 200);
    assert.equal(h.pendingValues().length, 0);
    assert.equal(h.timers.size, 0);
  });

  test(`${kind}: stalled cached body is bypassed even after its headers arrive`, async () => {
    const h = await harness(kind);
    h.cache.match = async () => new Response(new ReadableStream(), { headers: { "x-created": "1000000" } });
    const pending = h.request();
    await settle(); await h.advance(250);
    assert.equal((await pending).status, 200);
    assert.equal(h.produced, 1);
    assert.equal(h.timers.size, 0);
  });

  test(`${kind}: stalled cache read during publication cannot trap fresh data`, async () => {
    const h = await harness(kind);
    let reads = 0;
    h.cache.match = async () => ++reads === 1 ? undefined : never();
    const pending = h.request();
    await settle(); await h.advance(250);
    assert.equal((await pending).status, 200);
    assert.equal(h.stored.size, 0, "skip the write when current height cannot be checked");
    assert.equal(h.timers.size, 0);
  });

  test(`${kind}: concurrent readers share only plain data, never a Response body`, async () => {
    const h = await harness(kind);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    h.setProducer(async () => { await gate; return Response.json(kind === "live" ? { height: 1000 } : { network: { height: 1000 } }); });
    const first = h.request(), second = h.request();
    await settle();
    assert.equal(h.produced, 1);
    const shared = h.pendingValues();
    assert.equal(shared.length, 1);
    release();
    const [a, b, buffered] = await Promise.all([first, second, shared[0]]);
    assert.equal(buffered instanceof Response, false);
    assert.equal(typeof buffered.body, "string");
    assert.ok(Array.isArray(buffered.headers));
    assert.notEqual(a, b);
    assert.deepEqual(await a.json(), await b.json());
    assert.equal(h.timers.size, 0);
  });
}
