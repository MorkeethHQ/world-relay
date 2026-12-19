import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

// 19 Dec 2026 bar review: setup opened mid-form on a phone, and every reward
// button was painted the same, so the chosen one looked unselected.
describe("FAVOUR setup screens", () => {
  it("start at the top", () => {
    expect(source("../components/Feed.tsx")).toContain('view === "project-reviews") window.scrollTo(0, 0);');
  });

  it("do not paint an unchosen option with the fill of a chosen one", () => {
    const form = source("../components/CompanyCampaign.tsx");
    // favour-system.css gives button.bg-white and button.bg-gray-900 the same colours.
    expect(form).not.toContain('"bg-gray-900 text-white" : "bg-white');
    expect(form.match(/"bg-gray-900 text-white" : "bg-gray-100 /g)).toHaveLength(2);
  });
});
