// The $2 campaign payouts sign with their own wallet (Oscar, 7 Dec 2026, card
// favour8-own-wallet-7dec: YES, OWN WALLET). Throwaway test keys, no network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { getPayoutClients } from "@/lib/escrow";

const ESCROW_KEY = `0x${"11".repeat(32)}` as const;
const PAYOUT_KEY = `0x${"22".repeat(32)}` as const;
const payoutAddress = privateKeyToAccount(PAYOUT_KEY).address;

afterEach(() => vi.unstubAllEnvs());

describe("payout wallet", () => {
  it("signs with the payout key, not the escrow key", () => {
    vi.stubEnv("XMTP_WALLET_KEY", ESCROW_KEY);
    vi.stubEnv("FAVOUR_PAYOUT_WALLET_KEY", PAYOUT_KEY);
    expect(getPayoutClients()?.wallet.account.address).toBe(payoutAddress);
  });

  it("holds payouts when only the escrow key is set (no fallback)", () => {
    vi.stubEnv("XMTP_WALLET_KEY", ESCROW_KEY);
    vi.stubEnv("FAVOUR_PAYOUT_WALLET_KEY", "");
    expect(getPayoutClients()).toBeNull();
  });

  it("holds payouts when the payout key is the escrow wallet", () => {
    vi.stubEnv("XMTP_WALLET_KEY", ESCROW_KEY);
    vi.stubEnv("FAVOUR_PAYOUT_WALLET_KEY", ESCROW_KEY.slice(2));
    expect(getPayoutClients()).toBeNull();
  });

  it("holds payouts when the payout key cannot be read", () => {
    vi.stubEnv("FAVOUR_PAYOUT_WALLET_KEY", "not-a-key");
    expect(getPayoutClients()).toBeNull();
  });

  it("works without an escrow key set", () => {
    vi.stubEnv("XMTP_WALLET_KEY", "");
    vi.stubEnv("FAVOUR_PAYOUT_WALLET_KEY", PAYOUT_KEY);
    expect(getPayoutClients()?.wallet.account.address).toBe(payoutAddress);
  });
});
