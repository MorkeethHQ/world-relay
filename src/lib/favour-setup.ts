export type FavourSetupKind = "favour" | "campaign" | "project-review";
export interface FavourSetupDraft { kind: FavourSetupKind; ask: string }
export const EMPTY_FAVOUR_SETUP: FavourSetupDraft = { kind: "favour", ask: "" };

export function setupDraftForOwner(saved: { owner: string | null; draft: FavourSetupDraft }, owner: string | null): FavourSetupDraft {
  return saved.owner === owner ? saved.draft : EMPTY_FAVOUR_SETUP;
}

/** Select an existing UI flow, not a new request or payment contract. */
export function favourSetupTarget(draft: FavourSetupDraft): { view: "post" | "launch" | "project-reviews"; ask: string } | null {
  if (!draft.ask.trim()) return null;
  const view = draft.kind === "favour" ? "post" : draft.kind === "campaign" ? "launch" : draft.kind === "project-review" ? "project-reviews" : null;
  return view ? { view, ask: draft.ask } : null;
}
