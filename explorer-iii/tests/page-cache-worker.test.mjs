import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
const { Miniflare } = createRequire(require.resolve("wrangler"))("miniflare");
const source = await readFile(new URL("../worker/page-cache.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("page-cache.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const compiled = ts.transpileModule(ast.statements.filter((node) => !ts.isImportDeclaration(node))
  .map((node) => node.getFullText(ast)).join("\n"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;

test("concurrent Cloudflare invocations each receive the complete rendered HTML", { timeout: 20000 }, async () => {
  const runtime = new Miniflare({
    modules: true,
    compatibilityDate: "2026-08-06",
    script: `
      const EXPLORER_RELEASE_VERSION = "context-test";
      ${compiled}
      let renders = 0;
      export default {
        async fetch(request, env, ctx) {
          return cachedExplorerPage(request, ctx, async () => {
            const renderNumber = ++renders;
            await new Promise((resolve) => setTimeout(resolve, 80));
            const body = new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("page " + renderNumber));
                setTimeout(() => {
                  controller.enqueue(new TextEncoder().encode(" complete"));
                  controller.close();
                }, 150);
              },
            });
            return { response: new Response(body, { headers: { "content-type": "text/html" } }), cacheable: true };
          });
        },
      };
    `,
  });
  try {
    const pages = await Promise.all(Array.from({ length: 6 }, async () => {
      const response = await runtime.dispatchFetch("https://explorer.test/statistics");
      return { status: response.status, text: await response.text() };
    }));
    assert.deepEqual(pages, Array.from({ length: 6 }, () => ({ status: 200, text: "page 1 complete" })));
  } finally {
    await runtime.dispose();
  }
});
