import { json } from "../responses";
import { rpcFetch, rpcFetchNode, rpcNodePreference, cachedRpcFetchNode, trustedMainnetInfo } from "../rpc";
import type { RpcTransactions, RpcPoolTransaction, RpcPool, DecodedBlock, DecodedTransaction, RpcInfo, RpcOutputs, RpcEnvelope, RpcMethods } from "../rpc-types";
import { JUDECOIN_RPC_NODES } from "../constants";
import { validBlockHashes } from "../chain-details";
import { classifyTransaction } from "../transactions";
import { transactionExtra } from "../transaction-extra";

export async function transactionResponse(url: URL): Promise<Response> {
      const hash = (url.searchParams.get("hash") || "").toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(hash)) return json({ error: "Enter a valid 64-character transaction hash" }, 400);
      try {
        const response = await rpcFetch<RpcTransactions>("/get_transactions", {
          method: "POST",
          body: JSON.stringify({ txs_hashes: [hash], decode_as_json: true, tx_extra: true }),
        });
        let source = response.node;
        let tx = response.data?.txs?.[0];
        if (response.data?.untrusted || (tx && (response.data.txs.length !== 1 || tx.tx_hash?.toLowerCase() !== hash))) {
          throw new Error("The transaction response could not be verified");
        }
        if (!tx) {

          const lookupNodes = [...new Set([
            response.node,
            ...(rpcNodePreference.current ? [rpcNodePreference.current] : []),
            ...JUDECOIN_RPC_NODES,
          ])];
          let poolTransaction: RpcPoolTransaction | null | undefined = null;
          for (const node of lookupNodes) {
            try {
              const poolResponse = await cachedRpcFetchNode<RpcPool>(node, "/get_transaction_pool");
              if (poolResponse.data?.untrusted) continue;
              poolTransaction = (Array.isArray(poolResponse.data?.transactions) ? poolResponse.data.transactions : [])
                .find((transaction) => String(transaction.id_hash || "").toLowerCase() === hash);
              if (poolTransaction) {
                source = node;
                break;
              }
            } catch { continue; }
          }
          if (!poolTransaction) return json({ error: "Transaction not found" }, 404);
          tx = {
            tx_hash: hash,
            as_json: String(poolTransaction.tx_json || "{}"),
            block_height: 0,
            block_timestamp: Number(poolTransaction.receive_time || poolTransaction.last_relayed_time || 0),
            size: Number(poolTransaction.blob_size || poolTransaction.weight || 0),
            fee: Number(poolTransaction.fee || 0),
            in_pool: true,
            blink: Boolean(poolTransaction.blink),
            double_spend_seen: Boolean(poolTransaction.double_spend_seen),
            output_indices: [],
            extra: poolTransaction.extra,
          };
        }
        const parsed: DecodedTransaction = JSON.parse(tx.as_json || tx.tx_json || "{}");
        const extraBytes = Array.isArray(parsed.extra) ? parsed.extra : [];
        const { publicKey: txPublicKey, paymentId } = transactionExtra(extraBytes);
        const inputs = (parsed.vin || []).map((input, index: number) => {
          let absoluteOffset = 0;
          const keyOffsets = Array.isArray(input.key?.key_offsets)
            ? input.key.key_offsets.map((offset: unknown) => {
                absoluteOffset += Number(offset || 0);
                return absoluteOffset;
              })
            : [];
          return {
            index,
            type: input.gen ? "coinbase" : input.key ? "key" : "special",
            keyImage: String(input.key?.k_image || ""),
            amount: Number(input.key?.amount || 0),
            ringSize: keyOffsets.length,
            keyOffsets,
            ringMembers: [] as Array<{ index: number; outputKey: string; transactionHash: string; blockHeight: number; unlocked: boolean }>,
          };
        });
        const requestedRingOutputs = inputs.flatMap((input) => input.keyOffsets.map((offset: number) => ({ amount: input.amount, index: offset })));

        const inPool = tx.in_pool === true;
        if (!inPool && (!Number.isSafeInteger(tx.block_height) || tx.block_height < 0)) {
          throw new Error("Invalid transaction block height");
        }
        const [infoResponse, blockResponse] = await Promise.all([
          inPool ? null : rpcFetchNode<RpcInfo>(source, "/get_info"),
          inPool ? null : rpcFetchNode<RpcEnvelope<RpcMethods["get_block"]>>(source, "/json_rpc", {
            method: "POST",
            body: JSON.stringify({ jsonrpc: "2.0", id: "explorer-read-only", method: "get_block",
              params: { height: tx.block_height, fill_pow_hash: false } }),
          }),
          requestedRingOutputs.length ? rpcFetchNode<RpcOutputs>(source, "/get_outs", {
              method: "POST",
              body: JSON.stringify({ outputs: requestedRingOutputs, get_txid: true }),
            }).then((ringResponse) => {
            if (ringResponse.data?.untrusted) return;
            const ringOutputs = Array.isArray(ringResponse.data?.outs) ? ringResponse.data.outs : [];
            if (ringOutputs.length !== requestedRingOutputs.length) return;
            const verifiedMembers: Array<{ outputKey: string; transactionHash: string; blockHeight: number; unlocked: boolean }> = [];
            for (const member of ringOutputs) {
              if (!member || typeof member.key !== "string" || !/^[a-f0-9]{64}$/i.test(member.key)
                || typeof member.txid !== "string" || !/^[a-f0-9]{64}$/i.test(member.txid)
                || typeof member.height !== "number" || !Number.isSafeInteger(member.height) || member.height < 0
                || typeof member.unlocked !== "boolean") return;
              verifiedMembers.push({
                outputKey: member.key,
                transactionHash: member.txid,
                blockHeight: member.height,
                unlocked: member.unlocked,
              });
            }
            let cursor = 0;
            for (const input of inputs) {
              input.ringMembers = input.keyOffsets.map((offset: number) => {
                return {
                  index: offset,
                  ...verifiedMembers[cursor++],
                };
              });
            }
          }).catch(() => {

          }) : null,
        ]);
        const info = infoResponse?.data;
        const block = blockResponse?.data?.result;
        const header = block?.block_header;
        if (!inPool) {
          if (!trustedMainnetInfo(info) || !header || blockResponse?.data?.untrusted || block?.untrusted !== false || block?.status !== "OK"
            || header.height !== tx.block_height || header.height >= info.height || header.orphan_status
            || !/^[a-f0-9]{64}$/i.test(header.hash) || /^0+$/.test(header.hash)
            || (header.depth !== undefined && header.depth !== info.height - header.height - 1)
            || (header.height === info.height - 1 && header.hash.toLowerCase() !== info.top_block_hash.toLowerCase())) {
            throw new Error("The transaction block could not be verified against the current chain");
          }
          const decoded: DecodedBlock = JSON.parse(block.json || "{}");
          const hashes = block.tx_hashes ?? decoded.tx_hashes;
          const minerHash = block.miner_tx_hash ?? header.miner_tx_hash;
          const generation = parsed.vin?.[0]?.gen;
          const included = generation
            ? generation.height === header.height && minerHash?.toLowerCase() === hash
              && (header.miner_tx_hash === undefined || header.miner_tx_hash.toLowerCase() === hash)
            : validBlockHashes(hashes, header.num_txes) && hashes.some((value) => value.toLowerCase() === hash)
              && (decoded.tx_hashes === undefined || (validBlockHashes(decoded.tx_hashes, header.num_txes)
                && decoded.tx_hashes.every((value, index) => value.toLowerCase() === hashes[index].toLowerCase())));
          if (!included) throw new Error("The transaction was not found in the current main-chain block");
        }
        return json({
          type: "transaction",
          hash,
          blockHeight: inPool ? null : tx.block_height,
          blockHash: header?.hash,
          tipHeight: info ? info.height - 1 : undefined,
          tipHash: info?.top_block_hash,
          confirmations: info ? info.height - tx.block_height : 0,
          timestamp: header?.timestamp ?? (Number.isSafeInteger(tx.block_timestamp) ? tx.block_timestamp : null),
          size: tx.size,
          inPool,
          blink: Boolean(tx.blink),
          doubleSpendSeen: Boolean(tx.double_spend_seen),
          version: Number(parsed.version || 0),
          transactionType: Number(parsed.type || 0),
          txType: classifyTransaction(parsed, tx),
          unlockTime: Number(parsed.unlock_time || 0),
          fee: Number(parsed.rct_signatures?.txnFee || tx.fee || 0),
          ringCtType: Number(parsed.rct_signatures?.type || 0),
          publicKey: txPublicKey,
          paymentId,
          extra: extraBytes.map((value: number) => value.toString(16).padStart(2, "0")).join(""),
          inputs,
          outputs: (parsed.vout || []).map((output, index: number) => {
            const amount = typeof output.amount === "number" && Number.isFinite(output.amount) && output.amount >= 0
              ? output.amount : undefined;
            return {
              index,
              key: String(output.target?.key || ""),
              globalIndex: Number(tx.output_indices?.[index] ?? -1),
              unlockHeight: Number(parsed.output_unlock_times?.[index] ?? parsed.unlock_time ?? 0),
              ...(amount != null && amount > 0 ? { amount } : {}),
              confidential: amount === 0,
            };
          }),
          raw: parsed,
        });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : "Transaction lookup failed" }, 502);
      }
    }
