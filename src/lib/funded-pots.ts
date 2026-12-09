import { FAVOUR_POTS_VERSION, FavourStatus, favourIdFor, getFavourRecord } from "./favour-pots";
import { USDC_ADDRESS } from "./contracts";
import { usdToUnits } from "./escrow-v2";
import type { Task } from "./types";

export async function bookedPotsDepositStatus(task: Task): Promise<"funded" | "closed" | "unavailable"> {
  if (task.rewardType !== "usdc-v2" || task.escrowV2Version !== FAVOUR_POTS_VERSION || !task.escrowTxHash) return "funded";
  if (!/^0x[0-9a-f]{40}$/i.test(task.poster) || !/^0x[0-9a-f]{40}$/i.test(task.escrowV2Address ?? "")) return "unavailable";
  const record = await getFavourRecord(favourIdFor(task.poster as `0x${string}`, task.id), task.escrowV2Address as `0x${string}`).catch(() => null);
  if (!record) return "unavailable";
  if (record.status !== FavourStatus.Funded) return "closed";
  return record.funder.toLowerCase() === task.poster.toLowerCase() &&
    record.token.toLowerCase() === USDC_ADDRESS.toLowerCase() &&
    record.amount === usdToUnits(task.bountyUsdc) ? "funded" : "closed";
}

