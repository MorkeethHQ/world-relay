import { serverPayoutsOpen } from "../src/lib/server-payouts";

/** The same pause the server obeys. Closed, missing or unreadable all mean: send nothing. */
export async function stoppedByPause(): Promise<boolean> {
  if (await serverPayoutsOpen()) return false;
  console.error("Payouts are paused, or the pause could not be read. Nothing more is sent.");
  return true;
}
