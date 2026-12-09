import { describe, expect, it } from "vitest";
import { simplePaymentStep } from "@/lib/simple-payment";
import type { Task } from "@/lib/types";

const POSTER = "0x1111111111111111111111111111111111111111";
const RUNNER = "0x2222222222222222222222222222222222222222";

function paid(overrides: Partial<Task> = {}): Task {
  return {
    id: "paid-1",
    poster: POSTER,
    claimant: null,
    description: "Try the app and send one useful note",
    category: "review",
    location: "Online",
    bountyUsdc: 2,
    rewardType: "usdc-v2",
    status: "open",
    deadline: new Date(Date.now() + 86_400_000).toISOString(),
    createdAt: new Date().toISOString(),
    escrowTxHash: null,
    settlementTx: null,
    escrowV2RefundTx: null,
    pendingRelease: false,
    onChainId: null,
    verificationResult: null,
    ...overrides,
  } as Task;
}

describe("simple paid favour path", () => {
  it("shows a stranger one next action from accept through payment", () => {
    expect(simplePaymentStep(paid(), RUNNER)).toBe("accept");
    expect(simplePaymentStep(paid({ status: "claimed", claimant: RUNNER }), RUNNER)).toBe("wait");
    expect(simplePaymentStep(paid({ status: "claimed", claimant: RUNNER }), POSTER)).toBe("fund");
    expect(simplePaymentStep(paid({ status: "claimed", claimant: RUNNER, escrowTxHash: "0xfund" }), RUNNER)).toBe("prove");
    expect(simplePaymentStep(paid({ status: "claimed", claimant: RUNNER, escrowTxHash: "0xfund", pendingRelease: true }), POSTER)).toBe("pay");
    expect(simplePaymentStep(paid({ status: "completed", claimant: RUNNER, escrowTxHash: "0xfund", settlementTx: "0xpay" }), RUNNER)).toBe("done");
  });

  it("never sends the runner to proof before the escrow is funded", () => {
    expect(simplePaymentStep(paid({ status: "claimed", claimant: RUNNER }), RUNNER)).not.toBe("prove");
  });

  it("does not change points favours", () => {
    expect(simplePaymentStep(paid({ rewardType: "points" }), RUNNER)).toBeNull();
  });
});

// FAVOUR13 cold review round 1, finding 1 (8 Dec 2026). A pass writes status
// "completed" on a funded favour, and the USDC stays in escrow until the poster
// releases it. The board answered "done" ("Payment settled") and hid the pay
// button. These rows are the ones the pass path writes, seen through the same
// public view the app gets.
import { toApiTask } from "@/lib/task-serializer";
describe("a passed paid favour is not settled until the payout is recorded", () => {
  const passed = (o: Partial<Task> = {}) => paid({ status: "completed", claimant: RUNNER, escrowTxHash: "0xfund", escrowV2Address: "0x" + "cd".repeat(20), completionCount: 1, ...o } as Partial<Task>);
  for (const pendingRelease of [true, false]) {
    it(`the poster gets the pay step after a pass (pendingRelease ${pendingRelease})`, () => {
      const row = passed({ pendingRelease });
      expect(simplePaymentStep(toApiTask(row, POSTER) as unknown as Task, POSTER)).toBe("pay");
      expect(simplePaymentStep(toApiTask(row, RUNNER) as unknown as Task, RUNNER)).toBe("wait");
    });
  }
  it("done once the payout is recorded; a refund is its own end state (FAVOUR18)", () => {
    expect(simplePaymentStep(passed({ settlementTx: "0xpay" }), POSTER)).toBe("done");
    expect(simplePaymentStep(passed({ escrowV2RefundTx: "0xback" }), POSTER)).toBe("refunded");
  });
});

// FAVOUR18 journey walk (9 Dec 2026). An expired favour with $1 still in escrow
// told the funder "Payment settled. This favour is done.", and a refunded one
// said the same. Paid, held, refunded and never-funded are four different
// outcomes for a person's money, so each gets its own step.
describe("FAVOUR18: money that is held, refunded or never moved is not 'done'", () => {
  const funded = (o: Partial<Task> = {}) => paid({ claimant: RUNNER, escrowTxHash: "0xfund", ...o });
  for (const status of ["expired", "cancelled", "failed"] as const) {
    it(`a funded ${status} favour with no payout or refund is held, for both sides`, () => {
      expect(simplePaymentStep(funded({ status }), POSTER)).toBe("held");
      expect(simplePaymentStep(funded({ status }), RUNNER)).toBe("held");
      expect(simplePaymentStep(funded({ status }), null)).toBe("held");
    });
  }
  it("a refunded favour says refunded, never done", () => {
    for (const status of ["expired", "claimed", "cancelled"] as const) {
      expect(simplePaymentStep(funded({ status, escrowV2RefundTx: "0xrefund" }), POSTER)).toBe("refunded");
      expect(simplePaymentStep(funded({ status, escrowV2RefundTx: "0xrefund" }), RUNNER)).toBe("refunded");
    }
  });
  it("only a recorded payout is done", () => {
    expect(simplePaymentStep(funded({ status: "completed", settlementTx: "0xpay" }), POSTER)).toBe("done");
    expect(simplePaymentStep(funded({ status: "completed", settlementTx: "0xpay" }), RUNNER)).toBe("done");
  });
  it("a favour that closed before funding says no money moved", () => {
    for (const status of ["expired", "cancelled", "failed"] as const) {
      expect(simplePaymentStep(paid({ status }), POSTER)).toBe("closed");
      expect(simplePaymentStep(paid({ status, claimant: RUNNER }), RUNNER)).toBe("closed");
    }
  });
  it("a signed-out visitor on an open paid favour is offered accept (sign in first), not a dead wait", () => {
    expect(simplePaymentStep(paid(), null)).toBe("accept");
  });
});

// FAVOUR18 cold review, finding 1 (9 Dec 2026): "No money moved" was shown from
// the task row alone. A deposit that confirmed after the app stopped waiting,
// then a cancel, left USDC in escrow under that line.
import { closedMoney } from "@/lib/simple-payment";
describe("FAVOUR18 review: a closed favour's money comes from the chain", () => {
  const funded = { status: 1, refundable: false, deadline: "1800000000" };
  it("never says no money moved while the chain shows a deposit", () => {
    expect(closedMoney("closed", funded)).toBe("held");
    expect(closedMoney("closed", { ...funded, refundable: true })).toBe("reclaim");
  });
  it("says no money moved only when the chain shows no escrow", () => {
    expect(closedMoney("closed", null)).toBe("none");
    expect(closedMoney("closed", "failed")).toBe("check");
    expect(closedMoney("closed", "loading")).toBe("loading");
  });
  it("a refund on chain reads as refunded even before the row books it", () => {
    expect(closedMoney("held", { status: 3, refundable: false, deadline: "1" })).toBe("refunded");
  });
  it("held with an unreadable or released chain says check, never a promise", () => {
    expect(closedMoney("held", "failed")).toBe("check");
    expect(closedMoney("held", null)).toBe("check");
    expect(closedMoney("held", { status: 2, refundable: false, deadline: "1" })).toBe("check");
  });
  it("leaves live steps alone", () => {
    expect(closedMoney("pay", funded)).toBeNull();
    expect(closedMoney("done", funded)).toBeNull();
  });
});
