import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../worker/transaction-extra.ts", import.meta.url), "utf8");
const testModule = { exports: {} };
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { module: testModule, exports: testModule.exports });
const { transactionExtra } = testModule.exports;
const publicKey = Array(32).fill(0xab);
const paymentId = [0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18];
const nonce = [2, 9, 1, ...paymentId];
const expectedKey = "ab".repeat(32);
const expectedId = "1112131415161718";

test("transaction extra reads keys and encrypted payment IDs in either field order", () => {
  for (const bytes of [[1, ...publicKey, ...nonce], [...nonce, 1, ...publicKey]]) {
    const decoded = transactionExtra(bytes);
    assert.equal(decoded.publicKey, expectedKey);
    assert.equal(decoded.paymentId, expectedId);
  }
});

test("tag-like bytes inside keys and nonce content never become separate fields", () => {
  const keyWithMarkers = [2, 9, 1, ...paymentId, ...Array(21).fill(0xab)];
  const decoded = transactionExtra([1, ...keyWithMarkers]);
  assert.equal(decoded.publicKey, keyWithMarkers.map((byte) => byte.toString(16).padStart(2, "0")).join(""));
  assert.equal(decoded.paymentId, "");
  const nonceOnly = transactionExtra([2, 40, 1, ...Array(39).fill(0xab)]);
  assert.equal(nonceOnly.publicKey, "");
  assert.equal(nonceOnly.paymentId, "");
});

test("known length-prefixed fields and additional public keys are skipped at field boundaries", () => {
  for (const prefix of [
    [3, 33, 0, ...publicKey],
    [4, 1, ...publicKey],
    [0xde, 3, 1, 2, 3],
    [2, 0x80, 0x01, ...Array(128).fill(1)],
  ]) {
    const decoded = transactionExtra([...prefix, 1, ...publicKey, ...nonce]);
    assert.equal(decoded.publicKey, expectedKey);
    assert.equal(decoded.paymentId, expectedId);
  }
});

test("unknown, truncated, and invalid extra fields do not trigger raw-byte recovery", () => {
  for (const prefix of [[0x70], [0], [2, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], [4, 100]]) {
    const decoded = transactionExtra([...prefix, 1, ...publicKey, ...nonce]);
    assert.equal(decoded.publicKey, "");
    assert.equal(decoded.paymentId, "");
  }
  for (const bytes of [[1, 2, 3], [2, 9, 1, 2], [2, 0x80], [1, ...publicKey, -1]]) {
    const decoded = transactionExtra(bytes);
    assert.equal(decoded.publicKey, "");
    assert.equal(decoded.paymentId, "");
  }
  const prefix = transactionExtra([1, ...publicKey, 0x70, ...nonce]);
  assert.equal(prefix.publicKey, expectedKey);
  assert.equal(prefix.paymentId, "");
});
