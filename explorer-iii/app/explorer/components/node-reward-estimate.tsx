import type { RewardTurn } from "../node-tools";
import { compact, estimatedBlockWait, utcTimestamp } from "../formatters";

export function NodeRewardEstimate({ turn, now }: { turn?: RewardTurn; now: number }) {
  if (!turn || turn.time <= now) return <small title="No current estimate">—</small>;
  const estimate = "Estimated block " + compact(turn.height) + " · " + utcTimestamp(turn.time);
  return <small title={estimate}>≈ {estimatedBlockWait(1, turn.time - now)}</small>;
}
