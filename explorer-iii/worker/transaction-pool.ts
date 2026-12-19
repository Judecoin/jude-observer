import { JUDECOIN_RPC_NODES, EXPLORER_PAGE_SIZE } from "./constants";
import { cachedRpcResult, rpcFetchNode } from "./rpc";
import type { RpcInfo, RpcPool, RpcPoolTransaction, RpcTransaction, RpcTransactions } from "./rpc-types";
import { requireSynchronizedPoolQuorum, verifiedChainTransactionDetails } from "./transactions";

async function poolCandidate(node: string, signal: AbortSignal, observeHeight: (height: number) => void) {
  const [nodeInfo, pool] = await Promise.all([
    rpcFetchNode<RpcInfo>(node, "/get_info", { signal }),
    rpcFetchNode<RpcPool>(node, "/get_transaction_pool", { signal }),
  ]);
  const info = nodeInfo.data;
  const transactions = pool.data?.transactions;
  const confirmedEmpty = transactions === undefined && info?.tx_pool_size === 0;
  if (info?.status !== "OK" || info.mainnet !== true || info.nettype !== "mainnet"
    || !Number.isInteger(info.height) || info.height <= 0 || pool.data?.status !== "OK"
    || (!Array.isArray(transactions) && !confirmedEmpty)) {
    throw new Error("Invalid Judecoin transaction pool response");
  }
  observeHeight(info.height);
  const entries = Array.isArray(transactions) ? transactions : [];
  const requested = new Map<string, RpcPoolTransaction>();
  for (const transaction of entries) {
    const hash = String(transaction?.id_hash || "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash) || requested.has(hash)) {
      throw new Error("Invalid Judecoin pool transaction hash");
    }
    requested.set(hash, transaction);
  }

  const details: ReturnType<typeof verifiedChainTransactionDetails> = new Map();
  if (requested.size) {
    const response = await rpcFetchNode<RpcTransactions>(node, "/get_transactions", {
      method: "POST",
      signal,
      body: JSON.stringify({ txs_hashes: [...requested.keys()], decode_as_json: true, tx_extra: true }),
    });
    if (response.data?.status !== "OK" || !Array.isArray(response.data.txs)) {
      throw new Error("Invalid Judecoin pool transaction details");
    }
    const decoded = new Map<string, RpcTransaction>();
    for (const transaction of response.data.txs) {
      const hash = String(transaction?.tx_hash || "").toLowerCase();
      if (!requested.has(hash)) continue;
      if (decoded.has(hash)) throw new Error("Duplicate Judecoin pool transaction details");
      decoded.set(hash, transaction);
    }
    for (const [hash, transaction] of requested) {
      const detail = decoded.get(hash);
      if (!detail || typeof detail.in_pool !== "boolean"
        || (detail.in_pool && detail.block_height !== undefined && detail.block_height !== 0)
        || (!detail.in_pool && (!Number.isInteger(detail.block_height) || detail.block_height <= 0))) {
        throw new Error("Incomplete Judecoin pool transaction details");
      }
      if (!detail.in_pool || detail.double_spend_seen === true) continue;
      const verified = verifiedChainTransactionDetails([hash], [{
        ...transaction,
        ...detail,
        size: Number(transaction.blob_size ?? transaction.weight ?? detail.size),
        as_json: detail.as_json || detail.tx_json || transaction.tx_json,
      }]);
      details.set(hash, verified.get(hash)!);
    }
  }
  return { node, height: info.height, transactions: requested, details };
}

export async function transactionPoolSnapshot() {
  const response = await cachedRpcResult("transaction-pool:paired-v4", async () => {
    requireSynchronizedPoolQuorum(JUDECOIN_RPC_NODES.length);
    const controllers = JUDECOIN_RPC_NODES.map(() => new AbortController());
    let highestObservedHeight = 0;
    try {
      const candidates = JUDECOIN_RPC_NODES.map(async (node, index) => {
        const controller = controllers[index];
        try {
          return await poolCandidate(node, controller.signal, (height) => {
            highestObservedHeight = Math.max(highestObservedHeight, height);
          });
        } finally {
          controller.abort();
        }
      });
      const pairs = candidates.flatMap((candidate, index) => candidates.slice(index + 1).map(async (other) => {
        const pair = await Promise.all([candidate, other]);
        if (pair.some((pool) => pool.height !== highestObservedHeight)) {
          throw new Error("Judecoin transaction pools are at different heights");
        }
        return pair;
      }));
      const selected = await Promise.any(pairs).catch(() => {
        throw new Error("At least two synchronized Judecoin transaction pools are required");
      });
      const [first, second] = selected;
      const rawPool = [...first.transactions.entries()]
        .filter(([hash]) => second.transactions.has(hash) && (first.details.has(hash) || second.details.has(hash)))
        .map(([hash, transaction]) => ({
          hash,
          receivedAt: Number(transaction.receive_time || transaction.last_relayed_time || 0),
          detail: first.details.get(hash) ?? second.details.get(hash)!,
        }));
      const transactions = rawPool
        .sort((a, b) => b.receivedAt - a.receivedAt)
        .slice(0, EXPLORER_PAGE_SIZE)
        .map(({ hash, receivedAt, detail }) => ({ hash, receivedAt, ...detail }));
      return {
        node: first.node,
        data: {
          available: true,
          count: rawPool.length,
          totalBytes: rawPool.reduce((sum, transaction) => sum + transaction.detail.size, 0),
          transactions,
        },
      };
    } finally {
      controllers.forEach((controller) => controller.abort());
    }
  });
  return response.data;
}
