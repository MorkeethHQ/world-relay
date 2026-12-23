import { expect, it, vi } from "vitest";
import { keccak256 } from "viem";
import { retryForward } from "@/lib/escrow";

const chain = vi.hoisted(() => ({
  readContract: vi.fn(),
  getTransactionReceipt: vi.fn(),
  prepareTransactionRequest: vi.fn(),
  signTransaction: vi.fn(),
  sendRawTransaction: vi.fn(),
  writeContract: vi.fn(),
}));
const db = vi.hoisted(() => ({ value: "", unavailable: false }));
vi.mock("viem", async (original) => ({
  ...await original<typeof import("viem")>(),
  createWalletClient: () => chain,
  createPublicClient: () => chain,
}));
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    get: async (key: string) => key === "payouts:server" ? '{"open":true}' : db.value,
    set: async (_key: string, value: string) => {
      if (db.unavailable) throw new Error("storage unavailable");
      db.value = value;
      return "OK";
    },
    eval: async (_script: string, _keys: string[], [expected, next]: string[]) => {
      if (db.unavailable) throw new Error("storage unavailable");
      if ((JSON.parse(db.value).forwardTx ?? "") !== expected) return 0;
      db.value = next;
      return 1;
    },
  }),
}));

it("records the legacy forward hash before sending and holds the retry when status is unknown", async () => {
  vi.stubEnv("XMTP_WALLET_KEY", "0x" + "12".repeat(32));
  const recipient = "0x" + "34".repeat(20);
  const bytes = "0x11";
  const hash = keccak256(bytes);
  // A row this version wrote: it names the recipient, so a missing hash means nothing was sent.
  db.value = JSON.stringify({ released: true, forwarded: false, forwardTx: null, forwardRecipient: recipient });
  chain.readContract.mockImplementation(async ({ functionName }) => functionName === "getTask" ? { bounty: BigInt(1_000_000) } : BigInt(0));
  chain.prepareTransactionRequest.mockResolvedValue({});
  chain.signTransaction.mockResolvedValue(bytes);
  chain.sendRawTransaction.mockRejectedValue(new Error("Broadcast response lost"));
  chain.writeContract.mockRejectedValue(new Error("Broadcast response lost"));
  chain.getTransactionReceipt.mockRejectedValue(new Error("Unknown receipt"));
  try {
    expect(await retryForward(1, recipient)).toBeNull();
    expect(JSON.parse(db.value).forwardTx).toBe(hash);
    expect(await retryForward(1, recipient)).toBeNull();
    expect(chain.signTransaction).toHaveBeenCalledTimes(1);
    expect(chain.sendRawTransaction.mock.calls).toEqual([[{ serializedTransaction: bytes }], [{ serializedTransaction: bytes }]]);
  } finally {
    vi.unstubAllEnvs();
  }
});
