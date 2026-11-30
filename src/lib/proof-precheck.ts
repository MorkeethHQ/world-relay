import type { ProofMedia } from "./proof-media";

export type ProofPrecheck = { assessment: string; likely: "pass" | "marginal" | "retake" };
export interface ProofPrecheckIdentity {
  scope: string;
  taskDescription: string;
  imageBase64: string;
}
export interface ProofPrecheckState {
  identity: ProofPrecheckIdentity;
  loading: boolean;
  assessment: ProofPrecheck | null;
}

export function proofMediaScope(taskId: string, accountId: string | null, campaignId?: string | null): string {
  return JSON.stringify([taskId, accountId, campaignId ?? null]);
}

/** A render-time scope check prevents an old account/task's photo being checked for a new one. */
export function proofMediaForScope(selection: { scope: string; images: ProofMedia[] }, scope: string): ProofMedia[] {
  return selection.scope === scope ? selection.images : [];
}

export function makeProofPrecheckIdentity(
  scope: string, taskDescription: string, firstImageBase64: string | null, consent: boolean, blocked: boolean,
): ProofPrecheckIdentity | null {
  return consent && !blocked && firstImageBase64
    ? Object.freeze({ scope, taskDescription, imageBase64: firstImageBase64 }) : null;
}

export function sameProofPrecheckIdentity(a: ProofPrecheckIdentity | null, b: ProofPrecheckIdentity | null): boolean {
  return !!a && !!b && a.scope === b.scope && a.taskDescription === b.taskDescription && a.imageBase64 === b.imageBase64;
}

/** Also filter at render time; effect cleanup alone cannot hide A during the first render of B. */
export function currentProofPrecheck(state: ProofPrecheckState | null, identity: ProofPrecheckIdentity | null): ProofPrecheckState | null {
  return state && sameProofPrecheckIdentity(state.identity, identity) ? state : null;
}

/** The real parent effect delegates to this request owner. Obsolete results can never publish state. */
export function startProofPrecheck(
  identity: ProofPrecheckIdentity,
  onState: (state: ProofPrecheckState) => void,
  transport: typeof fetch = fetch,
): () => void {
  const controller = new AbortController();
  let active = true;
  onState({ identity, loading: true, assessment: null });
  void (async () => {
    let assessment: ProofPrecheck | null = null;
    try {
      const response = await transport("/api/proof-precheck", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({ proofConsent: true, imageBase64: identity.imageBase64, taskDescription: identity.taskDescription }),
      });
      if (!response.ok) return;
      const data = await response.json();
      if (typeof data.assessment === "string" && ["pass", "marginal", "retake"].includes(data.likely)) {
        assessment = { assessment: data.assessment, likely: data.likely };
      }
    } catch { /* Optional guidance is unavailable; never substitute guidance from another photo. */ }
    finally {
      if (active && !controller.signal.aborted) onState({ identity, loading: false, assessment });
    }
  })();
  return () => { active = false; controller.abort(); };
}
