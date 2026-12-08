import { afterEach, expect, it, vi } from "vitest";
import { fireWebhook } from "@/lib/webhooks";
import type { Task } from "@/lib/types";

afterEach(() => vi.unstubAllGlobals());

it.each([{ hiddenAt: "2026-12-08T19:00:00Z" }, { welcomeFor: "fixture" }])(
  "keeps a private proof and its callback payload inside the app",
  async (privateTask) => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    await fireWebhook({
      id: "fixture", callbackUrl: "https://example.test/fixture", status: "completed",
      proofImageUrl: "data:image/jpeg;base64,AAAA", ...privateTask,
    } as Task);
    expect(fetch).not.toHaveBeenCalled();
  },
);
