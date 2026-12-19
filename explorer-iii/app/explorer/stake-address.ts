export function isStakeAddress(value: unknown): value is string {
  return typeof value === "string" && /^J[1-9A-HJ-NP-Za-km-z]{96}$/.test(value);
}

export const STAKE_INDEX_MAX_NODES = 5_000;
export const STAKE_INDEX_MAX_ENTRIES = 15_000;
export type StakeAddressIndex = {
  height: number;
  topHash: string;
  incomplete: boolean;
  rows: Array<[string, string[]]>;
};

export async function stakeAddressDigest(address: string, topHash: string) {
  const bytes = new TextEncoder().encode(topHash + ":" + address);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function matchesStakeSnapshot(index: StakeAddressIndex, height: number, hash: string, keys: Set<string>) {
  if (!index || index.height !== height || index.topHash !== hash || !/^[a-f0-9]{64}$/.test(hash)
    || typeof index.incomplete !== "boolean" || !Array.isArray(index.rows)
    || index.rows.length !== keys.size || keys.size > STAKE_INDEX_MAX_NODES) return false;
  const remaining = new Set(keys);
  let count = 0;
  for (const row of index.rows) {
    if (!Array.isArray(row) || row.length !== 2 || !remaining.delete(row[0])
      || !Array.isArray(row[1]) || row[1].length > 10 || (!index.incomplete && !row[1].length)
      || row[1].some((digest) => typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) return false;
    count += row[1].length;
    if (count > STAKE_INDEX_MAX_ENTRIES) return false;
  }
  return !remaining.size;
}
