import { DEFAULT_ESCROW_V2_ADDRESS, ESCROW_V2_VERSION, escrowV2Address, getEscrowV2Record } from "./escrow-v2";
import { FAVOUR_POTS_VERSION, favourIdFor, favourPotsAddress, getFavourRecord } from "./favour-pots";
import { ORIGINAL_FAVOUR_POTS_ADDRESS } from "./favour-pots-v3";
import { getEscrowFundingIntent } from "./escrow-funding-intent";
import type { Task } from "./types";

/** Find an issued target or corroborate a historical deposit before using intake defaults. */
export async function resolveFundingTarget(task: Task, action: "read" | "prepare-fund" | "verify-funded"): Promise<Task> {
  if (task.rewardType !== "usdc-v2" || task.escrowTxHash || task.escrowV2Address || task.escrowV2Version != null) return task;
  const intent = await getEscrowFundingIntent(task.id);
  if (intent) return { ...task, escrowV2Address: intent.address, escrowV2Version: intent.version };
  if (!/^0x[0-9a-f]{40}$/i.test(task.poster)) return task;
  const unique = (current: `0x${string}`, original: `0x${string}`) =>
    current.toLowerCase() === original.toLowerCase() ? [current] : [current, original];
  const potsId = favourIdFor(task.poster as `0x${string}`, task.id);
  const targets = await Promise.all([
    ...unique(escrowV2Address(), DEFAULT_ESCROW_V2_ADDRESS).map(async (address) => ({
      address,
      version: ESCROW_V2_VERSION,
      status: (await getEscrowV2Record(task.id, address))?.status,
    })),
    ...unique(favourPotsAddress(), ORIGINAL_FAVOUR_POTS_ADDRESS).map(async (address) => ({
      address,
      version: FAVOUR_POTS_VERSION,
      status: (await getFavourRecord(potsId, address))?.status,
    })),
  ]);
  const funded = targets.filter(({ status }) => status != null && status !== 0);
  if (funded.length > 1) throw new Error("Conflicting escrow records");
  if (action !== "read" && targets.some(({ status }) => status == null)) {
    throw new Error("Could not check all known escrow contracts");
  }
  if (funded.length) return { ...task, escrowV2Address: funded[0].address, escrowV2Version: funded[0].version };
  return task;
}

