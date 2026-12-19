import type { ChainSnapshot, ServiceNodesSnapshot } from "../explorer-types";
import { isStakeAddress } from "./stake-address";
import { utcTimestamp } from "./formatters";

type ListedNode = ServiceNodesSnapshot["nodes"][number];
export type RewardTurn = { height: number; time: number };
export const nodeFilters = {
  all: "All nodes", active: "Active", unlocking: "Pending unlock",
  awaiting: "Awaiting contributions", decommissioned: "Decommissioned",
  proof: "Proof missing or > 2 h",
};

export const NODE_SEARCH_LIMIT = 100;

export function parseNodeSearch(value: string) {
  const keys = new Set<string>();
  const addresses = new Set<string>();
  const result = { keys, addresses, fragment: "", error: "", entryCount: 0 };
  if (value.length > 12_000) return { ...result, error: `Search up to ${NODE_SEARCH_LIMIT} public keys or addresses at a time.` };
  if (!value.trim()) return result;
  const terms = value.split(/[\s,;，；、]+/).filter(Boolean);
  result.entryCount = terms.length;
  if (terms.length > NODE_SEARCH_LIMIT) return { ...result, error: `Search up to ${NODE_SEARCH_LIMIT} public keys or addresses at a time.` };
  if (/^[a-f0-9]{6,63}$/i.test(value.trim())) {
    return { ...result, fragment: terms[0].toLowerCase() };
  }
  if (!terms.length || !terms.every((term) => /^[a-f0-9]{64}$/i.test(term) || isStakeAddress(term))) {
    return { ...result, error: "Enter a key fragment (6+ hex digits), or a list of full public keys and public staking addresses." };
  }
  for (const term of terms) {
    if (/^[a-f0-9]{64}$/i.test(term)) keys.add(term.toLowerCase());
    else addresses.add(term);
  }
  return result;
}

export function proofAlert(proof: number, now: number) {
  return !Number.isSafeInteger(proof) || proof <= 0 || now - proof > 7_200;
}

export function filterNodeList(nodes: ListedNode[], search: ReturnType<typeof parseNodeSearch>,
  filter: keyof typeof nodeFilters, proofNow: number, matchedKeys?: Set<string>) {
  if (search.error || (search.addresses.size && !matchedKeys)) return [];
  return nodes.filter((node) => {
    const key = node.publicKey.toLowerCase();
    if (search.fragment && !key.includes(search.fragment)) return false;
    if ((search.keys.size || search.addresses.size) && !search.keys.has(key) && !matchedKeys?.has(key)) return false;
    switch (filter) {
      case "active": return node.active;
      case "unlocking": return node.unlocking;
      case "awaiting": return !node.funded;
      case "decommissioned": return !node.active && node.funded && !node.unlocking;
      case "proof": return proofAlert(node.lastUptimeProof, proofNow);
      case "all": return true;
    }
  });
}

export function estimateNodeRewards(snapshot: ServiceNodesSnapshot | null, network: ChainSnapshot["network"] | null) {
  const turns = new Map<string, RewardTurn>();
  if (!snapshot || !network?.targetVerified || network.synced !== true
    || !Number.isSafeInteger(network.targetSeconds) || network.targetSeconds <= 0
    || !Number.isSafeInteger(network.latestBlockTimestamp) || network.latestBlockTimestamp <= 0
    || !Number.isSafeInteger(network.height) || network.height <= 0
    || !snapshot.topHash || snapshot.topHash !== network.topHash || snapshot.total !== snapshot.nodes.length) return turns;
  const active = snapshot.nodes.filter((node) => node.active);
  if (active.length !== snapshot.active || active.some((node) => !node.funded
    || !/^[a-f0-9]{64}$/i.test(node.publicKey) || !Number.isSafeInteger(node.lastRewardAt)
    || node.lastRewardAt <= 0 || node.lastRewardAt > network.height
    || !Number.isSafeInteger(node.unlockAt) || node.unlockAt < 0 || node.unlocking !== (node.unlockAt > 0))
    || new Set(active.map((node) => node.publicKey.toLowerCase())).size !== active.length) return turns;

  active.sort((a, b) => a.lastRewardAt - b.lastRewardAt || (a.rewardIndex ?? 0) - (b.rewardIndex ?? 0));
  let slots = 0;
  for (let start = 0; start < active.length;) {
    let end = start + 1;
    while (active[end]?.lastRewardAt === active[start].lastRewardAt) end++;
    const tied = active.slice(start, end);
    if (tied.length === 1 || (tied.every(({ rewardIndex: i }) => i != null && Number.isSafeInteger(i) && i >= 0 && i <= 0xffff_ffff)
      && new Set(tied.map((node) => node.rewardIndex)).size === tied.length)) {
      for (let i = start; i < end; i++) {
        const node = active[i];
        const height = network.height + slots + 1;
        if (node.unlocking && node.unlockAt <= height) continue;
        slots++;
        const time = network.latestBlockTimestamp + slots * network.targetSeconds;
        if (Number.isSafeInteger(time) && time <= 253_402_300_799) turns.set(node.publicKey, { height, time });
      }
    } else {
      if (tied.some((node) => node.unlocking && node.unlockAt <= network.height + slots + tied.length)) break;
      slots += tied.length;
    }
    start = end;
  }
  return turns;
}

function nodeCsvField(value: unknown) {
  const raw = String(value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ");
  const safe = /^\s*[=+@\-＝＋＠－]/u.test(raw) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function nodeCsv(nodes: ListedNode[], height: number, turns: Map<string, RewardTurn>, now: number) {
  const rows: unknown[][] = [[
    "Snapshot height", "Node public key", "Active", "Funded", "Unlock height", "Contributors",
    "Operator fee (%)", "Stake (JUDE)", "Registered height", "Last reward height",
    "Last uptime proof (UTC)", "Estimated next reward height", "Estimated next reward (UTC)", "Version",
  ]];
  for (const node of nodes) {
    const turn = turns.get(node.publicKey);
    const stake = Number.isSafeInteger(node.contributed) && node.contributed >= 0
      ? Math.floor(node.contributed / 1e9) + "." + String(node.contributed % 1e9).padStart(9, "0") : "";
    rows.push([
      height, node.publicKey, node.active, node.funded, node.unlockAt || "", node.contributors,
      node.operatorFee, stake, node.registeredAt, node.lastRewardAt || "",
      node.lastUptimeProof > 0 ? utcTimestamp(node.lastUptimeProof) : "",
      turn && turn.time > now ? turn.height : "", turn && turn.time > now ? utcTimestamp(turn.time) : "", node.version,
    ]);
  }
  return rows.map((row) => row.map(nodeCsvField).join(",")).join("\r\n") + "\r\n";
}

export function downloadNodeCsv(nodes: ListedNode[], height: number, turns: Map<string, RewardTurn>, now: number) {
  if (!nodes.length) return;
  const csv = nodeCsv(nodes, height, turns, now);
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "judecoin-nodes-" + height + ".csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
