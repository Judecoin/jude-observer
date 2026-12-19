import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
const { Miniflare } = createRequire(require.resolve("wrangler"))("miniflare");

async function compile(file) {
  const source = await readFile(new URL(`../worker/${file}.ts`, import.meta.url), "utf8");
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  return ts.transpileModule(ast.statements.filter((node) => !ts.isImportDeclaration(node))
    .map((node) => node.getFullText(ast)).join("\n"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

for (const kind of ["live", "chain"]) {
  test(`${kind}: concurrent Cloudflare invocations receive independent complete JSON bodies`, { timeout: 20000 }, async () => {
    const modules = await Promise.all(["cache-io", "responses", `${kind}-cache`].map(compile));
    const runtime = new Miniflare({
      modules: true, compatibilityDate: "2026-08-06",
      script: `
        ${modules.join("\n")}
        const CHAIN_CACHE_TTL_SECONDS = 600;
        const CHAIN_CACHE_CREATED_HEADER = "x-created";
        const CHAIN_CACHE_FRESH_MS = 5000;
        const CHAIN_CACHE_STALE_MS = 300000;
        const explorerPageSize = (value) => Number(value || 5);
        let produced = 0;
        async function createChainResponse() {
          const sequence = ++produced;
          await new Promise((resolve) => setTimeout(resolve, 80));
          return Response.json({ height: 1000, network: { height: 1000 }, sequence, complete: true });
        }
        export default {
          async fetch(request, env, ctx) {
            const url = new URL(request.url);
            ${kind === "live" ? `return cachedLiveResponse(url, {
              path: "/api/live", freshMs: 5000, staleMs: 300000, ttlSeconds: 600,
              createdHeader: "x-created", minimumHeight: 1000,
            }, createChainResponse, ctx);` : "return cachedChainResponse(request, url, ctx);"}
          }
        }
      `,
    });
    try {
      const responses = await Promise.all(Array.from({ length: 6 }, async () => {
        const response = await runtime.dispatchFetch(`https://explorer.test/api/${kind}`);
        return { status: response.status, data: await response.json() };
      }));
      assert.deepEqual(responses, Array.from({ length: 6 }, () => ({
        status: 200, data: { height: 1000, network: { height: 1000 }, sequence: 1, complete: true },
      })));
      const cached = await runtime.dispatchFetch(`https://explorer.test/api/${kind}`);
      assert.equal((await cached.json()).sequence, 1);
    } finally { await runtime.dispose(); }
  });
}
