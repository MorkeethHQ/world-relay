export type FavourSetupKind = "favour" | "campaign" | "project-review";
/** `kind` is null until the person picks one. Nothing is preselected for them. */
export interface FavourSetupDraft { kind: FavourSetupKind | null; ask: string }
export const EMPTY_FAVOUR_SETUP: FavourSetupDraft = { kind: null, ask: "" };

export function setupDraftForOwner(saved: { owner: string | null; draft: FavourSetupDraft }, owner: string | null): FavourSetupDraft {
  return saved.owner === owner ? saved.draft : EMPTY_FAVOUR_SETUP;
}

/**
 * Open the setup screen. An entry that names its kind in its own label
 * ("Request a favour") passes it. The for-teams entry passes null, so the
 * buyer picks the kind of ask and no earlier pick carries over.
 */
export function openSetupDraft(saved: { owner: string | null; draft: FavourSetupDraft }, owner: string | null, kind: FavourSetupKind | null): FavourSetupDraft {
  return { ...setupDraftForOwner(saved, owner), kind };
}

/** Select an existing UI flow, not a new request or payment contract. */
export function favourSetupTarget(draft: FavourSetupDraft): { view: "post" | "launch" | "project-reviews"; ask: string } | null {
  if (!draft.ask.trim()) return null;
  const view = draft.kind === "favour" ? "post" : draft.kind === "campaign" ? "launch" : draft.kind === "project-review" ? "project-reviews" : null;
  return view ? { view, ask: draft.ask } : null;
}

/**
 * The first-party STRIVE starter fills the form with STRIVE's own brief. Show it
 * only to a buyer who has typed STRIVE as the company, so every other company
 * sees the general starter alone (18 Dec 2026 product review, finding 2).
 */
export function showStriveStarter(company: string): boolean {
  return company.trim().toLowerCase() === "strive";
}
