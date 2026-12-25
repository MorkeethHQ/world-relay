import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A setting pasted with a line break at its end hid the World App link and the
// QR code from every browser visitor. The ID is cleaned in one place, and every
// reader goes through it.
const CLEAN = "app_1234567890abcdef1234567890abcdef";
const LINK = `https://world.org/mini-app?app_id=${CLEAN}&path=%2F`;
const provider = vi.hoisted(() => vi.fn(() => null));
vi.mock("@worldcoin/minikit-js/provider", () => ({ MiniKitProvider: provider }));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); provider.mockClear(); });

describe.each([["a line break", `${CLEAN}\n`], ["a Windows line break", `${CLEAN}\r\n`], ["spaces around it", ` ${CLEAN} `], ["nothing extra", CLEAN]])(
  "the World App ID with %s", (_name, setting) => {
    it("gives the browser visitor the link and the QR code", async () => {
      vi.stubEnv("NEXT_PUBLIC_WORLD_APP_ID", setting);
      const { WorldAppHandoff } = await import("@/components/WorldAppHandoff");
      const html = renderToStaticMarkup(createElement(WorldAppHandoff));
      expect(html).toContain(`href="${LINK.replace("&", "&amp;")}"`);
      expect(html).toContain("Scan with your phone");
    });

    it("reaches MiniKit clean", async () => {
      vi.stubEnv("NEXT_PUBLIC_WORLD_APP_ID", setting);
      const { MiniKitProvider } = await import("@/lib/minikit-provider");
      renderToStaticMarkup(createElement(MiniKitProvider, null, "page"));
      expect(provider).toHaveBeenCalledWith(expect.objectContaining({ props: { appId: CLEAN } }), undefined);
    });

    it("reaches the notification service clean", async () => {
      vi.stubEnv("NEXT_PUBLIC_WORLD_APP_ID", setting);
      vi.stubEnv("WORLD_NOTIFICATION_API_KEY", "test");
      const send = vi.fn<typeof fetch>(async () => new Response("{}"));
      vi.stubGlobal("fetch", send);
      const { notifyTaskClaimed } = await import("@/lib/notifications");
      await notifyTaskClaimed("0x1", "a favour");
      expect(JSON.parse(String(send.mock.calls[0][1]?.body)).app_id).toBe(CLEAN);
    });
  });

describe("a World App ID that is missing or wrong", () => {
  it.each(["", "\n", "app_your_app_id_here\n", `${CLEAN}0\n`, `${CLEAN}\n${CLEAN}`])("shows no link for %j", async (setting) => {
    vi.stubEnv("NEXT_PUBLIC_WORLD_APP_ID", setting);
    const { worldAppUrl } = await import("@/lib/world-app-link");
    expect(worldAppUrl()).toBeNull();
  });

  it("sends no notification when only a line break is set", async () => {
    vi.stubEnv("NEXT_PUBLIC_WORLD_APP_ID", "\n");
    vi.stubEnv("WORLD_NOTIFICATION_API_KEY", "test");
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    const { notifyTaskClaimed } = await import("@/lib/notifications");
    await notifyTaskClaimed("0x1", "a favour");
    expect(send).not.toHaveBeenCalled();
  });
});

it("reads the setting in one file only", () => {
  const src = join(process.cwd(), "src");
  const readers = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes("__tests__") && !f.includes(".test."))
    .filter((f) => readFileSync(join(src, f), "utf8").includes("process.env.NEXT_PUBLIC_WORLD_APP_ID"));
  expect(readers.map((f) => relative(src, join(src, f)))).toEqual(["lib/world-app-link.ts"]);
});
