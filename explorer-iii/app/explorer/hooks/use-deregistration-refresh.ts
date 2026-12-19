import type { Dispatch, SetStateAction } from "react";
import type { DeregistrationSnapshot } from "../../../worker/deregistration";
import { useEffect } from "react";
import { isValidDeregistrationSnapshot, newerDeregistrationSnapshot } from "../deregistration-model";
import type { DeregistrationRefreshStatus } from "../deregistration-model";
import { HIDDEN_TAB_REFRESH_DELAY_MS, TRANSACTION_POOL_REFRESH_DELAY_MS } from "../constants";

const DEREGISTRATION_REQUEST_TIMEOUT_MS = 45_000;
const DEREGISTRATION_REFRESH_DELAY_MS = 5_000;
const SNAPSHOT_KEY = "judecoin:verified-deregistration:v1";

export function useDeregistrationRefresh({ statisticsOnly, setDeregisteredSnapshot, setDeregisteredStatus, knownChainHeight }: {
  statisticsOnly: boolean;
  setDeregisteredSnapshot: Dispatch<SetStateAction<DeregistrationSnapshot | null>>;
  setDeregisteredStatus: Dispatch<SetStateAction<DeregistrationRefreshStatus>>;
  knownChainHeight: number;
}) {

  useEffect(() => {
    if (!statisticsOnly) return;
    try {
      const saved: unknown = JSON.parse(window.localStorage.getItem(SNAPSHOT_KEY) ?? "null");
      if (isValidDeregistrationSnapshot(saved)) {
        const age = Date.now() - Date.parse(saved.generatedAt);
        if (age >= 0 && age <= 86_400_000) {
          setDeregisteredSnapshot((current) => newerDeregistrationSnapshot(current, saved));
          setDeregisteredStatus("loading");
        }
      }
    } catch (storageError) { void storageError; }
    let active = true;
    let timer = 0;
    let deadline = 0;
    let inFlight = false;
    let controller: AbortController | null = null;
    const load = async () => {
      if (!active || inFlight) return;
      if (document.hidden) {
        timer = window.setTimeout(load, HIDDEN_TAB_REFRESH_DELAY_MS);
        return;
      }
      inFlight = true;
      controller = new AbortController();
      const requestController = controller;
      deadline = window.setTimeout(() => requestController.abort(), DEREGISTRATION_REQUEST_TIMEOUT_MS);
      let delay = TRANSACTION_POOL_REFRESH_DELAY_MS;
      try {
        const response = await fetch("/api/deregistered-service-nodes", { cache: "no-store", signal: requestController.signal });
        if (!response.ok) throw new Error("Deregistration data unavailable");
        const data = await response.json() as DeregistrationSnapshot;
        if (!active) return;
        if (data?.status === "syncing" && data.live === false) {
          setDeregisteredStatus("syncing");
        } else if (!isValidDeregistrationSnapshot(data)) {
          throw new Error("Invalid deregistration data");
        } else {
          setDeregisteredSnapshot((current) => newerDeregistrationSnapshot(current, data));
          try {
            const saved: unknown = JSON.parse(window.localStorage.getItem(SNAPSHOT_KEY) ?? "null");
            const selected = newerDeregistrationSnapshot(isValidDeregistrationSnapshot(saved) ? saved : null, data);
            window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(selected));
          } catch (storageError) { void storageError; }
          setDeregisteredStatus(Number(data.sourceHeight) < knownChainHeight ? "syncing" : "live");
          delay = DEREGISTRATION_REFRESH_DELAY_MS;
        }
      } catch {
        if (active) setDeregisteredStatus("retrying");
      } finally {
        inFlight = false;
        window.clearTimeout(deadline);
        if (active) timer = window.setTimeout(load, delay);
      }
    };
    const resume = () => {
      if (!document.hidden && !inFlight) {
        window.clearTimeout(timer);
        void load();
      }
    };
    document.addEventListener("visibilitychange", resume);
    void load();
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.clearTimeout(deadline);
      controller?.abort();
      document.removeEventListener("visibilitychange", resume);
    };
  }, [statisticsOnly, knownChainHeight, setDeregisteredSnapshot, setDeregisteredStatus]);
}
