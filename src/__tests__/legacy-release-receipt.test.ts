import { expect, it, vi } from "vitest";
import { keccak256 } from "viem";
import { releaseEscrow } from "@/lib/escrow";

const chain = vi.hoisted(() => ({
  readContract: vi.fn(),
  getTransactionReceipt: vi.fn(),
  getBlock: vi.fn(),
  getTransactionCount: vi.fn(),
  prepareTransactionRequest: vi.fn(),
  signTransaction: vi.fn(),
  sendRawTransaction: vi.fn(),
  writeContract: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));
const db = vi.hoisted(() => new Map<string, string>());
vi.mock("viem", async (original) => ({
  ...await original<typeof import("viem")>(),
  createWalletClient: () => chain,
  createPublicClient: () => chain,
}));
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    get: async (key: string) => key === "payouts:server" ? '{"open":true}' : db.get(key) ?? null,
    set: async (key: string, value: string, options?: { nx?: boolean }) => {
      if (options?.nx && db.has(key)) return null;
      db.set(key, value);
      return "OK";
    },
    del: async (key: string) => Number(db.delete(key)),
    eval: async (_script: string, [key]: string[], [expected, next]: string[]) => {
      if (key.startsWith("settle:lock:")) return db.get(key) === expected ? Number(db.delete(key)) : 0; // a run removes only its own lock
      const prior = JSON.parse(db.get(key) ?? "{}");
      if (!next) return prior.hash === expected ? Number(db.delete(key)) : 0;
      if ((prior.forwardTx ?? "") !== expected) return 0;
      db.set(key, next);
      return 1;
    },
  }),
}));

it("recovers a legacy release after confirmation was lost and forwards only once", async () => {
  vi.stubEnv("XMTP_WALLET_KEY", "0x" + "12".repeat(32));
  const recipient = "0x" + "34".repeat(20);
  const releaseHash = keccak256("0x11");
  const forwardHash = keccak256("0x22");
  let released = false;
  const relayer = await import("viem/accounts").then(({ privateKeyToAccount }) =>
    privateKeyToAccount(`0x${"12".repeat(32)}`).address);
  chain.readContract.mockImplementation(async ({ functionName }) => functionName === "getTask"
    ? { status: released ? 2 : 1, claimant: relayer, bounty: BigInt(1_000_000) } : BigInt(0));
  chain.prepareTransactionRequest.mockResolvedValue({ nonce: 10 });
  chain.signTransaction.mockResolvedValueOnce("0x11").mockResolvedValueOnce("0x22");
  chain.getTransactionReceipt.mockImplementation(async ({ hash }) => {
    if (hash === releaseHash && released) return { status: "success", transactionHash: releaseHash };
    throw new Error("Receipt is unavailable");
  });
  const loseReleaseResponse = () => {
    released = true;
    throw new Error("Release confirmed but response was lost");
  };
  chain.writeContract.mockImplementation(loseReleaseResponse);
  chain.sendRawTransaction.mockImplementation(async ({ serializedTransaction }) => {
    if (serializedTransaction === "0x11") {
      expect(db.get("settle:release:1")).toContain(releaseHash);
      loseReleaseResponse();
    }
    return forwardHash;
  });
  chain.waitForTransactionReceipt.mockResolvedValue({ status: "success", transactionHash: forwardHash });

  try {
    expect(await releaseEscrow(1, recipient)).toBeNull();
    expect(released).toBe(true);
    expect(await releaseEscrow(1, recipient)).toBe(forwardHash);
    expect(await releaseEscrow(1, recipient)).toBe(forwardHash);
    expect(chain.sendRawTransaction.mock.calls).toEqual([
      [{ serializedTransaction: "0x11" }], [{ serializedTransaction: "0x22" }],
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("clears a superseded release only after final chain state confirms the escrow is still held", async () => {
  db.clear();
  vi.resetAllMocks();
  vi.stubEnv("XMTP_WALLET_KEY", "0x" + "12".repeat(32));
  const recipient = "0x" + "34".repeat(20);
  const bytes = "0x11";
  const relayer = await import("viem/accounts").then(({ privateKeyToAccount }) =>
    privateKeyToAccount(`0x${"12".repeat(32)}`).address);
  const key = "settle:release:1";
  // A previously saved release has no receipt. The finalized nonce is the
  // evidence that those exact bytes cannot be included in the future.
  db.set(key, JSON.stringify({ hash: keccak256(bytes), bytes, nonce: 10, signer: relayer.toLowerCase(), recipient }));
  chain.getTransactionReceipt.mockRejectedValue(new Error("Receipt is unavailable"));
  chain.getBlock.mockResolvedValue({ number: BigInt(20) });
  chain.getTransactionCount.mockResolvedValue(11);
  chain.readContract.mockResolvedValueOnce({ status: 2, claimant: relayer })
    .mockResolvedValueOnce({ status: 1, claimant: relayer });

  try {
    expect(await releaseEscrow(1, recipient)).toBeNull();
    expect(db.has(key)).toBe(true);
    expect(await releaseEscrow(1, recipient)).toBeNull();
    expect(db.has(key)).toBe(false);
    expect(chain.sendRawTransaction).not.toHaveBeenCalled();
    expect(chain.getTransactionCount).toHaveBeenCalledWith({ address: relayer, blockNumber: BigInt(20) });
  } finally {
    vi.unstubAllEnvs();
  }
});
