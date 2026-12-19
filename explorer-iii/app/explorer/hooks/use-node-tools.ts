import { useEffect, useMemo, useState } from "react";
import type { ChainSnapshot, ServiceNodesSnapshot } from "../../explorer-types";
import { estimateNodeRewards, filterNodeList, nodeFilters, parseNodeSearch } from "../node-tools";
import { matchesStakeSnapshot, stakeAddressDigest, type StakeAddressIndex } from "../stake-address";

type RegistrationLoad = { hash: string; attempt: number; index: StakeAddressIndex | null };

function useAddressMatches(addresses: Set<string>, snapshot: ServiceNodesSnapshot | null, height: number) {
  const hash = addresses.size && snapshot?.topHash ? snapshot.topHash : "";
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<RegistrationLoad | null>(null);
  const hashing = useMemo(() => ({ addresses, id: Symbol() }), [addresses]);
  const [digests, setDigests] = useState<{ hash: string; id: symbol; values: Set<string> | null } | null>(null);
  useEffect(() => {
    if (!hash) return;
    const controller = new AbortController();
    let active = true;
    const timer = setTimeout(() => controller.abort(), 12_000);
    void fetch("/api/stake-address-index", {
      cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error("Unavailable");
      const index = await response.json() as StakeAddressIndex;
      if (active) setLoaded({ hash, attempt, index });
    }).catch(() => {
      if (active) setLoaded({ hash, attempt, index: null });
    }).finally(() => clearTimeout(timer));
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [hash, attempt]);

  useEffect(() => {
    if (!hash) return;
    let active = true;
    void Promise.all([...hashing.addresses].map((address) => stakeAddressDigest(address, hash))).then((values) => {
      if (active) setDigests({ hash, id: hashing.id, values: new Set(values) });
    }).catch(() => {
      if (active) setDigests({ hash, id: hashing.id, values: null });
    });
    return () => { active = false; };
  }, [hash, hashing]);

  const index = loaded?.hash === hash && loaded.attempt === attempt ? loaded.index : undefined;
  const wanted = digests?.hash === hash && digests.id === hashing.id ? digests.values : undefined;
  const matches = useMemo(() => {
    if (!snapshot || !hash || !wanted || !index) return;
    if (!matchesStakeSnapshot(index, height, hash, new Set(snapshot.nodes.map((node) => node.publicKey.toLowerCase())))) return;
    return new Set(index.rows.filter(([, hashes]) => hashes.some((value) => wanted.has(value))).map(([key]) => key));
  }, [snapshot, hash, height, index, wanted]);
  const retry = () => setAttempt((current) => current + 1);
  if (!addresses.size) return {};
  if (!hash) return { message: "Waiting for a verified registration snapshot." };
  if (wanted === null) return { message: "Address matching requires a secure browser connection." };
  if (wanted === undefined || index === undefined) return { message: "Checking public registrations…" };
  if (!matches) return { message: "Registrations could not be verified at this block.", retry };
  return { matches, message: index?.incomplete ? "Some public registration addresses are unavailable. Results may be incomplete." : "" };
}

export function useNodeTools(
  snapshot: ServiceNodesSnapshot | null, height: number, observedAt: string | null,
  network: ChainSnapshot["network"] | null, query: string, displayNow: number, live: boolean,
) {
  const [filter, setFilter] = useState<keyof typeof nodeFilters>("all");
  const search = useMemo(() => parseNodeSearch(query), [query]);
  const now = Math.floor(displayNow / 1000);
  const ageMs = displayNow - Date.parse(observedAt || "");
  const verified = live && network?.synced && network.height === height
    && network.topHash && network.topHash === snapshot?.topHash
    && ageMs >= -5_000 && ageMs <= 90_000;
  const { matches, message, retry } = useAddressMatches(search.addresses, verified ? snapshot : null, height);
  const recent = verified && network.latestBlockTimestamp <= now && now - network.latestBlockTimestamp <= 900;
  const turns = useMemo(() => estimateNodeRewards(recent ? snapshot : null, network), [recent, network, snapshot]);
  const sorted = useMemo(() => [...(snapshot?.nodes || [])].sort((a, b) =>
    b.lastRewardAt - a.lastRewardAt
    || b.registeredAt - a.registeredAt
    || a.publicKey.localeCompare(b.publicKey),
  ), [snapshot]);
  const proofNow = filter === "proof" ? now : 0;
  const nodes = useMemo(() => filterNodeList(sorted, search, filter, proofNow, matches),
    [sorted, search, filter, proofNow, matches]);
  const filtering = Boolean(query.trim()) || filter !== "all";
  return { nodes, turns, filter, setFilter, filtering, entryCount: search.entryCount, message: search.error || message, retry };
}
