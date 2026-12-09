import { expect, it, vi } from "vitest";
import type { Task } from "@/lib/types";
import { ORIGINAL_ESCROW_V2_ADDRESS, EscrowV2Status } from "@/lib/escrow-v2";
import { resolveFundingTarget } from "@/lib/escrow-funding-target";

vi.mock("@/lib/escrow-v2", async (original) => {
  const actual = await original<typeof import("@/lib/escrow-v2")>();
  return {
    ...actual,
    getEscrowV2Record: async (_id: string, address: string) => ({
      status: address === actual.ORIGINAL_ESCROW_V2_ADDRESS ? actual.EscrowV2Status.Refunded : actual.EscrowV2Status.None,
    }),
  };
});
vi.mock("@/lib/favour-pots", async (original) => ({
  ...await original<typeof import("@/lib/favour-pots")>(),
  getFavourRecord: async () => ({ status: 0 }),
}));
vi.mock("@/lib/escrow-funding-intent", () => ({ getEscrowFundingIntent: async () => null }));

it("finds historical v2 funding when both binding fields and the funding intent are missing", async () => {
  const row = { id: "historical", rewardType: "usdc-v2", poster: "0x" + "12".repeat(20) } as Task;
  expect(EscrowV2Status.Refunded).not.toBe(0);
  expect(await resolveFundingTarget(row, "verify-funded")).toMatchObject({
    escrowV2Address: ORIGINAL_ESCROW_V2_ADDRESS, escrowV2Version: 2,
  });
});
