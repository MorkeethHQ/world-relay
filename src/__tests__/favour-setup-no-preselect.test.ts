import { describe, expect, it } from "vitest";
import { EMPTY_FAVOUR_SETUP, favourSetupTarget, openSetupDraft, showStriveStarter } from "@/lib/favour-setup";

// 18 Dec 2026 product review: "For teams: plan a campaign" opened setup with
// "A campaign" checked, so a typed review ask landed on the long campaign form.
describe("FAVOUR setup picks nothing until the buyer chooses", () => {
  it("starts with no kind of ask", () => {
    expect(EMPTY_FAVOUR_SETUP.kind).toBeNull();
  });

  it("the for-teams entry opens with no kind, even after an earlier pick", () => {
    const saved = { owner: "u1", draft: { kind: "campaign" as const, ask: "Open my tide clock site" } };
    const draft = openSetupDraft(saved, "u1", null);
    expect(draft.kind).toBeNull();
    expect(draft.ask).toBe("Open my tide clock site");
  });

  it("a typed ask with no kind goes nowhere", () => {
    expect(favourSetupTarget({ kind: null, ask: "Open my tide clock site" })).toBeNull();
  });

  it("a review ask opens the short review form and keeps the ask", () => {
    const draft = { ...openSetupDraft({ owner: "u1", draft: EMPTY_FAVOUR_SETUP }, "u1", null), ask: "Open my tide clock site" };
    expect(favourSetupTarget({ ...draft, kind: "project-review" })).toEqual({ view: "project-reviews", ask: "Open my tide clock site" });
  });

  it("an entry that names its kind still sets it", () => {
    expect(openSetupDraft({ owner: null, draft: EMPTY_FAVOUR_SETUP }, "u1", "favour").kind).toBe("favour");
  });
});

describe("the STRIVE starter is for STRIVE only", () => {
  it("is hidden for an empty or other company", () => {
    expect(showStriveStarter("")).toBe(false);
    expect(showStriveStarter("Tide Clock Ltd")).toBe(false);
    expect(showStriveStarter("STRIVE Labs")).toBe(false);
  });
  it("shows once the company is STRIVE", () => {
    expect(showStriveStarter("STRIVE")).toBe(true);
    expect(showStriveStarter("  strive ")).toBe(true);
  });
});
