import { useEffect, useState } from "react";
import type { ChainSnapshot, ServiceNodesSnapshot } from "../../explorer-types";
import type { NetworkStats } from "../../../worker/network-stats";
import { bytes, compact, jude } from "../formatters";

type HealthProps = {
  network: ChainSnapshot["network"] | null;
  serviceNodes: ServiceNodesSnapshot | null;
  serviceNodeHeight: number;
  connection: "loading" | "live" | "offline";
  displayNow: number;
  openBlock: (id: number | string) => void;
};

export function pendingUnlockValue(nodes: ServiceNodesSnapshot | null): number | null {
  if (!nodes || !Array.isArray(nodes.unlockingNodes) || nodes.unlockingNodes.length !== nodes.exiting) return null;
  const seen = new Set<string>();
  let amount = 0;
  for (const row of nodes.unlockingNodes) {
    if (!row || typeof row.publicKey !== "string" || !row.publicKey || seen.has(row.publicKey.toLowerCase())
      || !Number.isSafeInteger(row.contributed) || row.contributed <= 0) return null;
    seen.add(row.publicKey.toLowerCase());
    amount += row.contributed;
  }
  return Number.isSafeInteger(amount) ? amount : null;
}

const healthCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const healthHash = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v) && !/^0+$/.test(v);

export function readHealthSample(data: NetworkStats | null, now: number) {
  const sync = data?.sync;
  if (!data || !sync || !healthCount(sync.total) || sync.total < 1 || !healthCount(sync.responding)
    || !healthCount(sync.matched) || sync.matched > sync.responding || sync.responding > sync.total
    || typeof data.fetchedAt !== "string" || !Number.isFinite(Date.parse(data.fetchedAt))
    || Math.abs(now - Date.parse(data.fetchedAt)) > 90_000) return null;
  if (sync.state === "conflict" || sync.state === "stale" || sync.state === "unavailable") return { sync };
  if (!["matched", "partial", "lagging"].includes(sync.state) || !healthCount(data.height) || !data.height
    || !healthHash(data.topHash) || !sync.matched || (sync.state === "matched" && sync.matched !== sync.total)) return null;
  const { window: day, checkpoint, supply, immutableHeight } = data;
  const complete = day && healthCount(day.start) && healthCount(day.end) && day.end - day.start === 86_400
    && Math.abs(day.end * 1_000 - Date.parse(data.fetchedAt)) < 15_000 && healthCount(day.blocks)
    && day.blocks > 0 && healthCount(day.transactions);
  return {
    sync, height: data.height, topHash: data.topHash.toLowerCase(), time: new Date(data.fetchedAt).toISOString().slice(11, 19),
    transactions: complete ? day.transactions : null,
    average: complete && day.blocks > 1 && day.averageBlockSeconds != null && Number.isFinite(day.averageBlockSeconds)
      && day.averageBlockSeconds > 0 ? day.averageBlockSeconds : null,
    checkpoint: checkpoint && healthCount(checkpoint.height) && checkpoint.height > 0 && checkpoint.height <= data.height
      && healthHash(checkpoint.hash) && healthCount(checkpoint.signatures) && checkpoint.signatures > 0 ? checkpoint : null,
    immutable: healthCount(immutableHeight) && immutableHeight > 0 && immutableHeight <= data.height ? immutableHeight : null,
    supply: supply && healthCount(supply.height) && supply.height <= data.height && data.height - supply.height <= 5
      && Number.isInteger(supply.coinbase) && supply.coinbase > 0 ? supply : null,
  };
}

function useHealthSample() {
  const [sample, setSample] = useState<NetworkStats | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    let disposed = false;
    const refresh = async () => {
      clearTimeout(timer);
      pending?.abort();
      if (disposed || document.hidden) return;
      const request = new AbortController();
      pending = request;
      const deadline = setTimeout(() => request.abort(), 10_000);
      try {
        const response = await fetch("/api/network-stats", { signal: request.signal, cache: "no-store" });
        const data = response.ok ? await response.json() as NetworkStats : null;
        if (pending === request && !disposed && !request.signal.aborted) setSample(data);
      } catch {
        if (pending === request && !disposed) setSample(null);
      } finally {
        clearTimeout(deadline);
        if (pending === request && !disposed && !document.hidden) timer = setTimeout(refresh, 30_000);
      }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      disposed = true;
      clearTimeout(timer);
      pending?.abort();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return sample;
}

export function MetricInfoButton({ target, label, expanded, onClick }: {
  target: string; label: string; expanded: boolean; onClick: () => void;
}) {
  return <button className="health-info" type="button" aria-controls={target} aria-label={label} title={label}
    aria-expanded={expanded} onClick={onClick}>
    <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <circle cx="10" cy="10" r="8" /><path d="M10 9.5v4M10 6.5v.2" />
    </svg>
  </button>;
}

export function NetworkHealth({ network, serviceNodes, serviceNodeHeight, connection, displayNow, openBlock }: HealthProps) {
  const [showDetails, setShowDetails] = useState(false);
  const sample = readHealthSample(useHealthSample(), displayNow);
  const sameHeight = !!network && sample?.height === network.height;
  const conflict = sample?.sync.state === "conflict" || (sameHeight && network?.topHash && network.topHash.toLowerCase() !== sample?.topHash);
  const online = connection === "live" && network?.synced;
  const aligned = online && sameHeight && !conflict && !!network?.topHash;
  const matched = aligned && sample?.sync.state === "matched" && sample.sync.total > 1;
  const usable = online && !conflict && sample?.height != null && Math.abs(network.height - sample.height) <= 1 ? sample : null;
  const status = conflict ? "Conflicting blocks" : connection === "offline" ? "Offline"
    : sample?.sync.state === "stale" ? "Stale block data"
    : !sample || sample.sync.state === "unavailable" ? "Awaiting node data"
    : !aligned ? "Checking chain tip" : sample.sync.matched > 1
      ? `${sample.sync.matched}/${sample.sync.total} nodes agree`
      : sample.sync.state === "lagging" ? "Nodes at different heights" : "One node reporting";
  const stake = online && !conflict && serviceNodeHeight === network.height && serviceNodes
    && (!serviceNodes.topHash || !network.topHash || serviceNodes.topHash.toLowerCase() === network.topHash.toLowerCase())
    && Number.isInteger(serviceNodes.totalContributed) && serviceNodes.totalContributed >= 0 ? serviceNodes.totalContributed : null;
  const ratio = aligned && stake != null && usable?.supply && stake <= usable.supply.coinbase
    ? (stake / usable.supply.coinbase * 100).toFixed(2) + "%" : null;
  const proof = usable?.checkpoint;
  const height = proof?.height ?? usable?.immutable;
  return <section className="network-health shell" aria-labelledby="health-title">
    <div className="health-header">
      <div className="health-heading">
        <h2 id="health-title">Network health</h2>
        <MetricInfoButton target="health-details" label="Network metric details" expanded={showDetails} onClick={() => setShowDetails(open => !open)} />
      </div>
      <span className={`health-status${matched ? " matched" : conflict || connection === "offline" ? " warning" : ""}`} role="status">{status}</span>
      <a className="section-link" href="/statistics#network-upgrade">VIEW POS HISTORY →</a>
    </div>
    <div id="health-details" hidden={!showDetails}>
      {usable && <p>Sampled at <span translate="no">#{compact(usable.height)} · {usable.time} UTC</span></p>}
      {network && <p>Active protocol <span translate="no">v{network.hardFork}</span> · <span className="block-size-limit">Block weight limit {bytes(network.blockSizeLimit)}</span></p>}
      <p>Core version identifies the published Judecoin release. Individual nodes may run other versions.</p>
      <p>Transaction counts exclude block rewards. Average block time uses the same 24-hour window.</p>
      <p>The staking ratio is the share of issued JUDE staked in service nodes.</p>
      <p>{proof ? `Checkpoint #${compact(proof.height)} · ${compact(proof.signatures)} reported signature${proof.signatures === 1 ? "" : "s"}` : height != null ? "The node reported an immutable height without a signed checkpoint." : "No signed checkpoint available."}</p>
    </div>
    <dl className="health-metrics">
      <div><dt>24h transactions</dt><dd translate="no">{usable?.transactions != null ? compact(usable.transactions) : "—"}</dd></div>
      <div><dt>Avg. block time</dt><dd translate="no">{usable?.average != null ? <>{usable.average.toFixed(1)} <i>s</i></> : "—"}</dd></div>
      <div className="health-stake"><dt>Total staked<span> (JUDE)</span></dt><dd translate="no">{stake != null ? <>{jude(stake)} <i>JUDE</i></> : "—"}</dd></div>
      <div><dt>Staking ratio</dt><dd translate="no">{ratio ?? "—"}</dd></div>
      <div><dt>{proof || height == null ? "Latest checkpoint" : "Immutable height"}</dt>
        <dd translate="no">{height != null ? <button type="button" onClick={() => openBlock(proof?.hash ?? height)} aria-label={`View block ${height}`}>#{compact(height)}</button> : "—"}</dd>
      </div>
    </dl>
  </section>;
}
