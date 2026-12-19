import type { Dispatch, SetStateAction, RefObject } from "react";
import type { NetworkPreview } from "../../explorer-types";
import type { NetworkStats } from "../../../worker/network-stats";
import { useEffect } from "react";
import { HIDDEN_TAB_REFRESH_DELAY_MS, NETWORK_REFRESH_DELAY_MS } from "../constants";
import { clearChainRequests, fetchExplorerJson, fetchNetworkPreview } from "../requests";
import { clearLedgerCheckpoints } from "../ledger-requests";
import { clearBranchSnapshots, rememberNetworkPreview, isProvisionalSnapshot } from "../snapshot-store";
import { isNewerHeightSnapshot } from "../snapshot-validation";

export type ClientHead = {
  head: NetworkPreview | null;
  displaced: NetworkPreview | null;
  checking: boolean;
};

export function needsTipCheck(guard: ClientHead, data: NetworkPreview) {
  const { head, displaced } = guard;
  const { height, topHash } = data.network;
  return Boolean((head?.network.height === height && head.network.topHash
    && head.network.topHash.toLowerCase() !== topHash?.toLowerCase())
    || (displaced?.network.height === height && displaced.network.topHash
      && (!topHash || displaced.network.topHash.toLowerCase() === topHash.toLowerCase())));
}

function corroboratedTip(data: NetworkPreview, evidence: NetworkStats, previous: NetworkPreview | null) {
  const now = Date.now();
  const observed = Date.parse(evidence?.fetchedAt);
  const received = Date.parse(data.fetchedAt);
  const sync = evidence?.sync;
  return Boolean(data.network.height > 0 && data.network.topHash && data.network.synced
    && evidence?.height === data.network.height && typeof evidence.topHash === "string"
    && evidence.topHash.toLowerCase() === data.network.topHash.toLowerCase()
    && sync?.state === "matched" && Number.isSafeInteger(sync.matched) && sync.matched >= 2
    && sync.responding === sync.matched && sync.total === sync.matched
    && (!previous || observed >= Date.parse(previous.fetchedAt))
    && [observed, received].every((time) => time >= now - 45_000 && time <= now + 10_000));
}

export function useNetworkRefresh({ setConnection, highestKnownHeightRef, setNetworkPreview, serviceNodeRefreshRef, quorumRefreshRef, headRef, onReplacement }: {
  setConnection: Dispatch<SetStateAction<"live" | "loading" | "offline">>;
  highestKnownHeightRef: RefObject<number>;
  setNetworkPreview: Dispatch<SetStateAction<NetworkPreview | null>>;
  serviceNodeRefreshRef: RefObject<(() => void) | null>;
  quorumRefreshRef: RefObject<(() => void) | null>;
  headRef: RefObject<ClientHead>;
  onReplacement: (head: NetworkPreview, displaced: NetworkPreview | null) => void;
}) {
  useEffect(() => {
    let active = true;
    let timer = 0;
    let inFlight = false;
    let nextCheck = 0;
    const controller = new AbortController();
    const refreshNetwork = async () => {
      if (!active || inFlight) return;
      if (document.hidden) {
        timer = window.setTimeout(refreshNetwork, HIDDEN_TAB_REFRESH_DELAY_MS);
        return;
      }
      inFlight = true;
      try {
        const data = await fetchNetworkPreview();
        if (!active) return;
        const previousHeight = highestKnownHeightRef.current;
        const guard = headRef.current;
        if (data.network.height < previousHeight || needsTipCheck(guard, data)) {
          guard.checking = true;
          setConnection("loading");
          if (!data.network.topHash || !data.network.synced || Date.now() < nextCheck) return;
          nextCheck = Date.now() + 10_000;
          const evidence = await fetchExplorerJson<NetworkStats>("/api/network-stats", "Tip verification unavailable", 8_000, controller.signal);
          if (!active || highestKnownHeightRef.current !== previousHeight || !corroboratedTip(data, evidence, guard.head)) return;
          clearChainRequests();
          clearLedgerCheckpoints();
          clearBranchSnapshots();
          setNetworkPreview(rememberNetworkPreview(data) ?? data);
          onReplacement(data, guard.head);
          setConnection("live");
          return;
        }
        guard.checking = false;
        setConnection("live");
        highestKnownHeightRef.current = Math.max(highestKnownHeightRef.current, data.network.height);
        const accepted = rememberNetworkPreview(data);
        if (accepted) guard.head = accepted;
        if (accepted) setNetworkPreview((current) => !current || isProvisionalSnapshot(current) || isNewerHeightSnapshot(
          current.network.height, current.fetchedAt, accepted.network.height, accepted.fetchedAt,
        ) ? accepted : current);
        if (data.network.height > previousHeight) {
          serviceNodeRefreshRef.current?.();
          quorumRefreshRef.current?.();
        }
      } catch {
        if (active) setConnection("offline");
      } finally {
        inFlight = false;
        if (active) timer = window.setTimeout(refreshNetwork, NETWORK_REFRESH_DELAY_MS);
      }
    };
    const resume = () => {
      if (!document.hidden && !inFlight) {
        window.clearTimeout(timer);
        void refreshNetwork();
      }
    };
    document.addEventListener("visibilitychange", resume);
    void refreshNetwork();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [headRef, highestKnownHeightRef, onReplacement, quorumRefreshRef, serviceNodeRefreshRef, setConnection, setNetworkPreview]);
}
