import { json } from "../responses";
import { jsonRpc, rpcFetchNode, trustedMainnetInfo } from "../rpc";
import { validBlockHashes } from "../chain-details";
import type { RpcHeader, DecodedBlock, RpcTransactions, RpcTransaction, DecodedTransaction, RpcInfo } from "../rpc-types";
import { transactionExtra } from "../transaction-extra";

export async function blockResponse(url: URL): Promise<Response> {
      const id = url.searchParams.get("id") || "";
      const isHeight = /^\d{1,10}$/.test(id);
      const isHash = /^[a-f0-9]{64}$/i.test(id);
      if (!isHeight && !isHash) return json({ error: "Enter a valid block height or 64-character block hash" }, 400);
      try {
        const response = await jsonRpc("get_block", isHeight ? { height: Number(id) } : { hash: id.toLowerCase() });
        const header = response.data?.result?.block_header as RpcHeader | undefined;
        if (!header) return json({ error: "Block not found" }, 404);
        const blockResult = response.data.result;
        if (response.data.untrusted || blockResult.untrusted || blockResult.status !== "OK"
          || !Number.isSafeInteger(header.height) || header.height < 0 || !/^[a-f0-9]{64}$/i.test(header.hash) || /^0+$/.test(header.hash)
          || (isHeight ? header.height !== Number(id) : header.hash.toLowerCase() !== id.toLowerCase())) {
          throw new Error("The returned block did not match the requested block");
        }
        const parsedBlock: DecodedBlock = JSON.parse(blockResult.json || "{}");
        const rawTransactionHashes = blockResult.tx_hashes ?? parsedBlock.tx_hashes ?? (header.num_txes === 0 ? [] : null);
        const transactionHashes = validBlockHashes(rawTransactionHashes, header.num_txes)
          && (parsedBlock.tx_hashes === undefined || (validBlockHashes(parsedBlock.tx_hashes, header.num_txes)
            && parsedBlock.tx_hashes.every((hash, index) => hash.toLowerCase() === rawTransactionHashes[index].toLowerCase())))
          ? rawTransactionHashes.map((hash) => hash.toLowerCase()) : null;
        const minerHash = String(blockResult.miner_tx_hash || header.miner_tx_hash || "");
        const [infoResponse, minerResponse] = await Promise.all([
          rpcFetchNode<RpcInfo>(response.node, "/get_info").catch(() => null),
          minerHash ? rpcFetchNode<RpcTransactions>(response.node, "/get_transactions", {
            method: "POST",
            body: JSON.stringify({ txs_hashes: [minerHash], decode_as_json: true }),
          }).catch(() => null) : null,
        ]);
        const info = infoResponse?.data;
        const tip = trustedMainnetInfo(info) ? info : null;
        const orphan = header.orphan_status === true;
        const confirmed = tip && blockResult.untrusted === false && header.height < tip.height
          && (header.depth === undefined || header.depth === tip.height - header.height - 1)
          && (header.height !== tip.height - 1 || header.hash.toLowerCase() === tip.top_block_hash.toLowerCase());
        const miner = minerResponse?.data?.txs?.[0];
        const minerRecord: Partial<RpcTransaction> = miner && !minerResponse?.data.untrusted && !miner.in_pool
          && miner.tx_hash?.toLowerCase() === minerHash.toLowerCase() && miner.block_height === header.height ? miner : {};
        const minerTransaction: DecodedTransaction = JSON.parse(minerRecord.as_json || JSON.stringify(parsedBlock.miner_tx || {}));
        const extraBytes = Array.isArray(minerTransaction.extra) ? minerTransaction.extra : [];
        const { publicKey: txPublicKey } = transactionExtra(extraBytes);
        const outputs = (minerTransaction.vout || []).map((output, index: number) => ({
          index,
          amount: Number(output.amount || 0),
          key: String(output.target?.key || ""),
          globalIndex: Number(minerRecord.output_indices?.[index] ?? -1),
          unlockHeight: Number(minerTransaction.output_unlock_times?.[index] ?? minerTransaction.unlock_time ?? 0),
        }));
        return json({
          type: "block",
          height: header.height,
          hash: header.hash,
          timestamp: header.timestamp,
          transactions: header.num_txes,
          transactionHashes,
          size: header.block_size,
          difficulty: header.difficulty,
          majorVersion: header.major_version,
          minorVersion: Number(header.minor_version || 0),
          orphan,
          tipHeight: tip ? tip.height - 1 : undefined,
          tipHash: tip?.top_block_hash,
          confirmations: orphan ? 0 : confirmed ? tip.height - header.height : null,
          reward: Number(header.reward || 0),
          minerTransaction: {
            hash: minerHash,
            publicKey: txPublicKey,
            version: Number(minerTransaction.version || 0),
            type: Number(minerTransaction.type || 0),
            unlockHeight: Number(minerTransaction.unlock_time || 0),
            size: Number(minerRecord.size || 0),
            fee: Number(minerTransaction.rct_signatures?.txnFee || 0),
            ringCtType: Number(minerTransaction.rct_signatures?.type || 0),
            serviceNodeWinner: String(header.service_node_winner || ""),
            extra: extraBytes.map((value: number) => value.toString(16).padStart(2, "0")).join(""),
            outputs,
            raw: minerTransaction,
          },
        });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : "Block lookup failed" }, 502);
      }
    }
