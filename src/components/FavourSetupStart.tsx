"use client";
import type { FavourSetupDraft, FavourSetupKind } from "@/lib/favour-setup";

export function FavourSetupStart({ draft, onChange, onContinue, onCancel }: {
  draft: FavourSetupDraft;
  onChange: (draft: FavourSetupDraft) => void;
  onContinue: () => void;
  onCancel: () => void;
}) {
  const choices: { kind: FavourSetupKind; title: string; detail: string }[] = [
    { kind: "favour", title: "One favour", detail: "Ask someone to do one useful thing. No project required." },
    { kind: "campaign", title: "A campaign", detail: "Plan connected pieces of work. Existing campaign details and publishing rules come next." },
    { kind: "project-review", title: "A project review", detail: "Ask people to try your project and report what happened." },
  ];
  return <section className="favour-setup-start">
    <button type="button" className="project-outline" onClick={onCancel}>Back to FAVOUR</button>
    <p className="project-kicker">Set up an ask · 1 of 2</p>
    <h1>What do you need help with?</h1>
    <p>Start with the ask. It can be a favour, a campaign or a project review.</p>
    <fieldset><legend>Choose the kind of ask</legend>{choices.map(choice => <label key={choice.kind}>
      <input type="radio" name="setup-kind" checked={draft.kind === choice.kind} onChange={() => onChange({ ...draft, kind: choice.kind })} />
      <span><strong>{choice.title}</strong><small>{choice.detail}</small></span>
    </label>)}</fieldset>
    <label className="favour-setup-ask">What should someone do?<textarea value={draft.ask} onChange={event => onChange({ ...draft, ask: event.target.value })} rows={4} maxLength={500} placeholder="Describe the useful thing you want someone to try, make or find out." /></label>
    <button type="button" className="project-primary" onClick={onContinue} disabled={!draft.kind || !draft.ask.trim()}>Next: details</button>
    <p className="project-muted">This step saves or publishes nothing. The next screen keeps the existing requirements for the kind of ask you choose.</p>
  </section>;
}
