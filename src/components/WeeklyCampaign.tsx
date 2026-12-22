"use client";

import { useEffect, useState } from "react";
import type { WeeklyResult, WeeklyView } from "@/lib/weekly-campaigns";

// The Monday campaign, above the campaign stage. It renders nothing until the
// server says one is approved and open, so the page is unchanged without one.

// The random id PageTracker already keeps for this browser. Without storage there
// is no stable id, and a second tap could count again, so no answer is sent.
function deviceId(): string | null {
  try {
    const known = localStorage.getItem("favour_cid");
    if (known) return known;
    const made = crypto.randomUUID();
    localStorage.setItem("favour_cid", made);
    return made;
  } catch {
    return null;
  }
}
const givenKey = (id: string) => `favour_weekly_${id}`;

function LastWeek({ result }: { result: WeeklyResult }) {
  if (result.state === "unavailable") return <p>The result could not load. Try again later.</p>;
  if (result.state === "empty") return <p>Nobody answered last week.</p>;
  const most = Math.max(...result.answers.map((a) => a.count));
  return <>
    <ul className="weekly-result">{result.answers.map((a) => <li key={a.label} data-most={a.count === most}>
      <span>{a.label}</span><strong>{a.count}</strong>
      <i aria-hidden><b style={{ width: `${(a.count / result.total) * 100}%` }} /></i>
    </li>)}</ul>
    <p>{result.total === 1 ? "1 answer" : `${result.total} answers`}. One per device.</p>
  </>;
}

export function WeeklyCampaign() {
  const [view, setView] = useState<WeeklyView | null>(null);
  const [given, setGiven] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/weekly")
      .then((r) => (r.ok ? r.json() : null))
      .then((v: WeeklyView | null) => {
        if (!live || !v) return;
        if (v.current) try { setGiven(localStorage.getItem(givenKey(v.current.id))); } catch { /* no storage */ }
        setView(v);
      })
      .catch(() => { /* The rest of the page does not depend on this. */ });
    return () => { live = false; };
  }, []);

  const current = view?.current;
  const last = view?.last;
  if (!current && !last) return null;

  async function answer(id: string, choice: string) {
    if (sending) return;
    const cid = deviceId();
    if (!cid) { setError("This browser blocks storage, so an answer cannot be saved."); return; }
    setSending(true);
    setError(null);
    try {
      const res = await fetch("/api/weekly", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, answer: choice, cid }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setGiven(data.answer);
      try { localStorage.setItem(givenKey(id), data.answer); } catch { /* the server still has it */ }
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Your answer was not saved. Try again.");
    } finally {
      setSending(false);
    }
  }

  return (
    <section aria-label="This Monday" className="campaign-stage campaign-discovery stories-discovery weekly-campaign">
      <div className="discovery-grid">
        {last && <article className="discovery-card weekly-split"><div className="discovery-card-copy">
          <div>
            <p className="campaign-kicker">Last week · {last.project}</p>
            <h3>{last.question}</h3>
          </div>
          <div><LastWeek result={last.result} /></div>
        </div></article>}
        {current && <article className={`discovery-card ${current.picture ? "weekly-pictured" : "weekly-split"}`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {current.picture && <img src={current.picture.src} alt={current.picture.alt} />}
          <div className="discovery-card-copy">
            <div>
              <p className="campaign-kicker">New this Monday · {current.project}</p>
              <h3>{current.title}</h3>
              <p>{current.action}</p>
              <a className="weekly-open" href={current.link} target="_blank" rel="noopener noreferrer">Open {current.project}</a>
            </div>
            <div>
              <p className="weekly-question">{current.question}</p>
              {given
                ? <p role="status">Your answer: {current.answers.find((a) => a.id === given)?.label ?? "saved"}. See what everyone said next Monday.</p>
                : <>
                  {current.answers.map((a) => <button key={a.id} type="button" className={a.id === "failed" ? "weekly-failed" : "weekly-answer"} disabled={sending} onClick={() => answer(current.id, a.id)}>{a.label}</button>)}
                  <p>One tap. No sign-in. See what everyone said next Monday.</p>
                </>}
              {error && <p role="alert">{error}</p>}
            </div>
          </div>
        </article>}
      </div>
    </section>
  );
}
