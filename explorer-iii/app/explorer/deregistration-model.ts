import type { DeregistrationSnapshot } from "../../worker/deregistration";

export type DeregistrationRefreshStatus = "loading" | "live" | "syncing" | "retrying";

export function isValidDeregistrationSnapshot(value: unknown): value is DeregistrationSnapshot {
  const data = value as DeregistrationSnapshot | null;
  if (!data || data.live !== true || data.status !== "live"
    || !Number.isSafeInteger(data.total) || Number(data.total) < 0
    || !Number.isSafeInteger(data.sourceHeight) || Number(data.sourceHeight) < 0
    || !Number.isSafeInteger(data.indexedThrough) || data.indexedThrough < 0
    || data.indexedThrough > Number(data.sourceHeight)
    || typeof data.generatedAt !== "string" || !Number.isFinite(Date.parse(data.generatedAt))
    || data.unresolvedKeyImages !== 0 || !Array.isArray(data.nodes)
    || data.nodes.length !== data.total) return false;
  return data.nodes.every((node) => node && /^[a-f0-9]{64}$/i.test(node.publicKey)
    && Number.isSafeInteger(node.registeredAt) && node.registeredAt >= 0
    && Number.isSafeInteger(node.unlockedAt) && node.unlockedAt > Number(data.sourceHeight)
    && Number.isSafeInteger(node.contributions) && node.contributions > 0
    && node.unlockHeightVerified === true)
    && new Set(data.nodes.map((node) => node.publicKey.toLowerCase())).size === data.total;
}

export function newerDeregistrationSnapshot(current: DeregistrationSnapshot | null, next: DeregistrationSnapshot) {
  if (!current || Number(next.sourceHeight) > Number(current.sourceHeight)) return next;
  if (next.sourceHeight === current.sourceHeight
    && Date.parse(next.generatedAt) > Date.parse(current.generatedAt)) return next;
  return current;
}
