"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { hapticTap, hapticSuccess, hapticError } from "@/lib/minikit-helpers";
import { CategoryIcon } from "@/components/CategoryIcon";
import { acceptDay, juryGameOn, pips, verdictRetryable, type JuryDayView } from "@/lib/jury-game";

export type JuryCard = {
  cardId: string;
  // null for a TEXT card: a real text proof, or an AI-made decoy.
  proofImageUrl: string | null;
  proofNote: string | null;
  description: string;
  category: string;
  location: string;
};

type Flash = { correct: boolean; isMatch: boolean; points: number; decoy?: boolean } | null;

// REAL OR NOT — swipe right if the photo proves THIS favour, left if it
// doesn't. Full-screen immersive deck; verdicts are final; correct calls pay
// 1 pt (daily cap server-side). The jury never moves money.
export function JuryMode({
  userId,
  onClose,
  onReauth,
  initialCards,
}: {
  userId: string | null;
  onClose: () => void;
  // Added 2026-09-20 with the session gate on POST /api/jury. Before it, a 403
  // was swallowed by `res.ok ? json : null`: the card still flew off the deck,
  // the score never moved, and nothing on screen said why. A silent failure that
  // looks exactly like success is the worst shape available, so the verdict now
  // repairs the session once and says so when it cannot.
  onReauth?: () => void | Promise<void>;
  // The deck the feed already issued for its "Review a proof" preview
  // (2026-09-21). GET /api/jury ISSUES cards and stores each answer server-side,
  // so fetching again on open would issue a second deck for one visit. When given,
  // these exact cards are judged and no second deck is issued.
  initialCards?: JuryCard[];
}) {
  const [cards, setCards] = useState<JuryCard[]>(initialCards ?? []);
  const [loading, setLoading] = useState(!(initialCards && initialCards.length > 0));
  const [flash, setFlash] = useState<Flash>(null);
  const [session, setSession] = useState({ judged: 0, correct: 0, points: 0 });
  const [dx, setDx] = useState(0);
  // One-time explainer before the first swipe (Oscar: walk through the concept
  // first). Shown until dismissed, then never again for this device.
  const [showIntro, setShowIntro] = useState(false);
  const startX = useRef(0);
  const dragging = useRef(false);
  const busy = useRef(false);
  // At most one re-authentication per visit to the deck. A person who declines
  // must not be asked again on every swipe.
  const authTried = useRef(false);
  const [needsAuth, setNeedsAuth] = useState(false);
  // R2d, 14 Oct 2026: a verdict the server could not save comes back to the top
  // of the deck with this note, so the person can send it again.
  // The id of the card that came back, so only ITS later success clears the note.
  const [notSaved, setNotSaved] = useState<string | null>(null);
  // THE DAILY GAME (day bet, 14 Oct 2026), shown only with the switch on. Both
  // come from the server: GET /api/jury/record on open, then each verdict's `day`.
  const game = juryGameOn();
  const [day, setDay] = useState<JuryDayView | null>(null);
  const [goalMoment, setGoalMoment] = useState<JuryDayView | null>(null);
  // Every server answer goes through acceptDay, in arrival order. The ref holds
  // the day shown, so the goal moment is decided on the same answer that wins.
  const dayRef = useRef<JuryDayView | null>(null);
  // R2d, 14 Oct 2026: a queued celebration fired after a newer day landed. A
  // newer accepted day now cancels it, and on firing it checks it is still the
  // day shown.
  const goalTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const takeDay = useCallback((next: JuryDayView) => {
    const { day: shown, celebrate } = acceptDay(dayRef.current, next);
    // Only a new date cancels a queued stamp: verdict 11 landing inside the
    // 700 ms must not swallow the 10/10 (edge ruled 14 Oct 2026).
    if (shown.date !== dayRef.current?.date) {
      goalTimers.current.forEach(clearTimeout); goalTimers.current = []; setGoalMoment(null);
    }
    dayRef.current = shown;
    setDay(shown);
    if (celebrate) {
      goalTimers.current = [
        setTimeout(() => { if (dayRef.current?.date === next.date) { hapticSuccess(); setGoalMoment(next); } }, 700),
        setTimeout(() => setGoalMoment(null), 3200),
      ];
    }
  }, []);
  useEffect(() => () => goalTimers.current.forEach(clearTimeout), []);
  useEffect(() => {
    if (!game || !userId) return;
    let live = true;
    fetch("/api/jury/record", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live && d?.day && typeof d.day.today === "number") takeDay(d.day); })
      .catch(() => {});
    return () => { live = false; };
  }, [game, userId, takeDay]);

  // PLAYABLE FOREVER (2026-09-21). `practice` is set by the server when this judge
  // has ruled on every live proof: the deck is a replay of real, verified proofs
  // that earns no points. `deal` fetches the next deck, live if new proofs have
  // landed, practice otherwise, so the game never ends in a dead end.
  const [practice, setPractice] = useState(false);
  const deal = useCallback(() => {
    setLoading(true);
    const url = `/api/jury${userId ? `?address=${encodeURIComponent(userId)}` : ""}`;
    fetch(url)
      .then((r) => r.json())
      .then((d) => { setCards(d.cards || []); setPractice(!!d.practice); })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [userId]);

  useEffect(() => {
    if (initialCards && initialCards.length > 0) return;
    deal();
  }, [deal, initialCards]);

  useEffect(() => {
    try {
      if (!localStorage.getItem("favour_jury_intro_seen")) setShowIntro(true);
    } catch {}
  }, []);

  const dismissIntro = () => {
    try { localStorage.setItem("favour_jury_intro_seen", "1"); } catch {}
    hapticTap();
    setShowIntro(false);
  };

  // Warm the NEXT proof image while the current card is on top, so advancing
  // never waits on a network fetch (the main source of the swipe lag).
  useEffect(() => {
    const next = cards[1]?.proofImageUrl ?? null;
    if (next && typeof window !== "undefined") {
      const img = new window.Image();
      img.src = next;
    }
  }, [cards]);

  const card = cards[0];

  const vote = useCallback((saidMatch: boolean) => {
    if (!card || busy.current) return;
    busy.current = true;
    hapticTap();
    setDx(saidMatch ? 500 : -500);
    const cardId = card.cardId;
    const votedCard = card;

    // Advance IMMEDIATELY — the deck must never wait on the network (the
    // v1 await here made every verdict lag and the card feel stuck).
    // Removed BY ID, never by position (R2e, 14 Oct 2026): a card restored by a
    // "not saved" answer can be on top when a later card's timer fires.
    setTimeout(() => {
      setCards((c) => c.filter((x) => x.cardId !== cardId));
      setDx(0);
      busy.current = false;
    }, 110);

    // Resolve the verdict in the background; flash lands on the next card.
    if (userId) {
      const send = () =>
        fetch("/api/jury", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: userId, cardId, verdict: saidMatch ? "match" : "not" }),
        });

      (async () => {
        let res = await send();
        if (res.status === 403) {
          const err = await res.clone().json().catch(() => ({} as Record<string, unknown>));
          if (err.code === "reauth_required" && onReauth && !authTried.current) {
            authTried.current = true;
            await onReauth();
            res = await send();
          }
          if (res.status === 403) {
            // Said out loud, because the points are not being awarded.
            setNeedsAuth(true);
            return null;
          }
        }
        if (!res.ok) {
          const err = await res.json().catch(() => ({} as Record<string, unknown>));
          if (verdictRetryable(res.status, err)) {
            // The card left the screen at 110 ms. Put it back on top after that.
            setTimeout(() => setCards((c) => (c.some((x) => x.cardId === cardId) ? c : [votedCard, ...c])), 140);
            setNotSaved(cardId);
          }
          return null;
        }
        return res.json();
      })()
        .then((result: { correct: boolean; isMatch: boolean; pointsAwarded: number; practice?: boolean; decoy?: boolean; day?: JuryDayView | null } | null) => {
          if (!result) return;
          setNeedsAuth(false);
          setNotSaved((id) => (id === cardId ? null : id));
          // The goal moment comes only from an answer acceptDay keeps.
          if (game && result.day && typeof result.day.today === "number") takeDay(result.day);
          if (result.correct) hapticSuccess(); else hapticError();
          setFlash({ correct: result.correct, isMatch: result.isMatch, points: result.pointsAwarded, decoy: !!result.decoy });
          setSession((s) => ({
            judged: s.judged + 1,
            correct: s.correct + (result.correct ? 1 : 0),
            points: s.points + result.pointsAwarded,
          }));
          // A decoy reveal stays up longer: it is the moment the game is for.
          setTimeout(() => setFlash(null), result.decoy ? 1600 : 800);
        })
        .catch(() => {});
    }
  }, [card, userId, onReauth, game, takeDay]);

  const onTouchStart = (e: React.TouchEvent) => {
    if (busy.current) return;
    dragging.current = true;
    startX.current = e.touches[0].clientX;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (!dragging.current || busy.current) return;
    setDx(e.touches[0].clientX - startX.current);
  };
  const onTouchEnd = () => {
    if (!dragging.current || busy.current) return;
    dragging.current = false;
    if (dx > 90) vote(true);
    else if (dx < -90) vote(false);
    else setDx(0);
  };

  const tilt = Math.max(-14, Math.min(14, dx / 12));
  const leanReal = dx > 40;
  const leanNot = dx < -40;

  return (
    // z-[60] so the immersive deck covers the app's fixed bottom nav (z-50) —
    // the nav was overlaying and cropping the verdict buttons.
    <div className="fixed inset-0 z-[60] bg-gray-50 flex flex-col" style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}>
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4">
        <button onClick={() => { hapticTap(); onClose(); }} className="w-9 h-9 rounded-full bg-white border border-gray-200 flex items-center justify-center active:scale-95 transition-transform" aria-label="Close">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#111827" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
        </button>
        <p className="text-[13px] font-bold text-gray-900 tracking-widest">REAL OR NOT</p>
        <div className="text-right min-w-[36px]">
          {game && day ? (
            <p className="text-[13px] font-bold text-gray-900 tabular-nums">{day.today}/{day.goal}</p>
          ) : session.judged > 0 && (
            <p className="text-[11px] text-gray-400">{session.correct}/{session.judged}{session.points > 0 ? ` · +${session.points}` : ""}</p>
          )}
        </div>
      </div>

      {game && day && (
        <div className="mx-5 -mt-1 mb-3 grid gap-1" style={{ gridTemplateColumns: `repeat(${day.goal}, minmax(0, 1fr))` }} aria-label={`${day.today} of ${day.goal} today`}>
          {pips(day).map((on, i) => <span key={i} className={`h-1.5 rounded-full transition-colors duration-200 ${on ? "bg-gray-900" : "bg-gray-200"}`} />)}
        </div>
      )}

      {/* Inside the one Review feature: proofs the automatic check flagged, which
          qualified reviewers decide. Not a second entry on the board. */}
      {!showIntro && <a href="/jury/appeals" className="mx-5 mb-3 min-h-[44px] flex items-center justify-center rounded-full border border-gray-300 bg-white text-[14px] font-semibold text-gray-900">Decide flagged proofs</a>}

      {notSaved && (
        <div className="mx-5 mb-2 rounded-2xl bg-gray-900 px-4 py-3" role="alert">
          <p className="text-[12px] text-white leading-snug">Not saved. Your last card is back on top: swipe it again.</p>
        </div>
      )}

      {needsAuth && (
        <div className="mx-5 mb-2 rounded-2xl bg-gray-900 px-4 py-3 flex items-center gap-3" role="alert">
          <p className="flex-1 text-[12px] text-white leading-snug">
            Your verdicts are not earning points. Sign in again to get credit.
          </p>
          {onReauth && (
            <button
              type="button"
              onClick={() => { hapticTap(); authTried.current = false; onReauth(); }}
              className="text-[12px] font-semibold text-gray-900 bg-white rounded-full px-3 py-1.5 active:scale-95 transition-transform"
            >
              Sign in
            </button>
          )}
        </div>
      )}

      {/* Said up front, not only at the reveal: some cards are fakes on purpose. */}
      {!showIntro && <p className="px-5 pb-2 text-[12px] text-gray-500">Some cards are AI-made decoys. Call them Not.</p>}

      {practice && (
        <div className="mx-5 mb-2 rounded-2xl bg-gray-100 px-4 py-2.5" role="status">
          <p className="text-[12px] font-semibold text-gray-900">Practice round</p>
          <p className="text-[12px] text-gray-600 leading-snug">Real proofs you have already judged. Call them for practice; they earn no points. New live proofs come back when favours are completed.</p>
        </div>
      )}

      {/* Card stage */}
      <div className="flex-1 relative px-5 pb-2 overflow-hidden">
        {showIntro ? (
          <div className="absolute inset-0 mx-auto max-w-lg flex flex-col px-5">
            <style>{`
              @keyframes juryDemoTilt {0%,12%{transform:translateX(0) rotate(0)}28%,40%{transform:translateX(34px) rotate(9deg)}56%,60%{transform:translateX(0) rotate(0)}76%,88%{transform:translateX(-34px) rotate(-9deg)}100%{transform:translateX(0) rotate(0)}}
              @keyframes juryStampReal {0%,16%{opacity:0}28%,44%{opacity:1}58%,100%{opacity:0}}
              @keyframes juryStampNot {0%,60%{opacity:0}76%,90%{opacity:1}96%,100%{opacity:0}}
              @keyframes juryStepIn {from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
              .jury-demo{animation:juryDemoTilt 4.2s ease-in-out infinite}
              .jury-stamp-real{opacity:0;animation:juryStampReal 4.2s ease-in-out infinite}
              .jury-stamp-not{opacity:0;animation:juryStampNot 4.2s ease-in-out infinite}
              .jury-step{opacity:0;animation:juryStepIn .32s ease-out forwards}
              @media (prefers-reduced-motion: reduce){.jury-demo,.jury-stamp-real,.jury-stamp-not,.jury-step{animation:none}.jury-step{opacity:1}}
            `}</style>
            <div className="flex-1 min-h-0 flex items-center justify-center">
              <div className="jury-demo relative w-[188px] h-[236px] rounded-3xl bg-white border border-gray-200 shadow-lg overflow-hidden">
                <div className="px-4 pt-4">
                  <span className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold">Example favour</span>
                  <p className="text-[13px] font-semibold text-gray-900 leading-snug mt-1">Make somebody a coffee</p>
                </div>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/hero/coffee.jpg" alt="" className="absolute bottom-0 inset-x-0 w-full object-cover" style={{ height: 150 }} />
                <div className="jury-stamp-real absolute bottom-8 left-3 rotate-[-12deg] border-4 border-green-500 text-green-500 font-black text-xl px-2.5 py-0.5 rounded-lg" style={{ background: "#fff" }}>REAL</div>
                <div className="jury-stamp-not absolute bottom-8 right-3 rotate-[12deg] border-4 border-red-500 text-red-500 font-black text-xl px-2.5 py-0.5 rounded-lg" style={{ background: "#fff" }}>NOT</div>
              </div>
            </div>
            <div className="space-y-3 pb-5">
              {[
                "You see a favour, and the proof somebody sent for it.",
                "Does the proof show that favour? Swipe right for real, left for not.",
                "Some proofs sit under the wrong favour. A few are made by AI. Swipe left on both.",
                "Each right call is a point, up to 20 points a day.",
              ].map((t, i) => (
                <div key={i} className="jury-step flex items-start gap-3" style={{ animationDelay: `${0.1 + i * 0.09}s` }}>
                  <span className="mt-0.5 w-5 h-5 rounded-full bg-gray-900 text-white text-[11px] font-bold flex items-center justify-center shrink-0">{i + 1}</span>
                  <p className="text-[13px] text-gray-600 leading-snug">{t}</p>
                </div>
              ))}
            </div>
            <button onClick={dismissIntro} className="mb-6 mt-5 w-full shrink-0 min-h-[52px] rounded-full bg-gray-900 text-white text-[16px] font-semibold active:scale-[0.98] transition-transform" style={{ marginBottom: "calc(env(safe-area-inset-bottom, 0px) + 24px)" }}>
              Start judging
            </button>
          </div>
        ) : loading ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="w-8 h-8 border-2 border-gray-200 border-t-gray-900 rounded-full animate-spin" />
          </div>
        ) : !card ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-8 text-center">
            {session.judged > 0 ? (
              <>
                {/* Celebratory finish: the deck's done, thank the human. Staggered
                    entrance so it lands as a moment, not just an empty state. */}
                <div className="w-20 h-20 rounded-full bg-green-500 flex items-center justify-center animate-[countUp_0.5s_ease-out]">
                  <svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
                </div>
                <div className="animate-[fadeSlideIn_0.4s_ease-out_0.1s_both]">
                  <p className="text-2xl font-bold text-gray-900">Thanks for keeping FAVOUR human</p>
                  <p className="text-sm text-gray-400 mt-1">You judged every proof in the deck.</p>
                </div>
                <div className="flex items-center gap-2 animate-[fadeSlideIn_0.4s_ease-out_0.2s_both]">
                  <div className="px-4 py-2 rounded-xl bg-gray-100">
                    <p className="text-lg font-bold text-gray-900 tabular-nums leading-none">{session.correct}/{session.judged}</p>
                    <p className="text-[10px] text-gray-400 uppercase tracking-wide mt-1">called right</p>
                  </div>
                  {session.points > 0 && (
                    <div className="px-4 py-2 rounded-xl bg-amber-50">
                      <p className="text-lg font-bold text-amber-600 tabular-nums leading-none">+{session.points}</p>
                      <p className="text-[10px] text-amber-500 uppercase tracking-wide mt-1">points</p>
                    </div>
                  )}
                </div>
                <p className="text-xs text-gray-400 animate-[fadeSlideIn_0.4s_ease-out_0.3s_both]">
                  {practice ? "Another practice round is ready. Practice earns no points." : "New proofs land as favours get completed. Until then, keep playing on real past proofs, for practice."}
                </p>
                <button
                  onClick={() => { hapticTap(); setSession({ judged: 0, correct: 0, points: 0 }); deal(); }}
                  className="mt-1 w-full max-w-xs min-h-[48px] rounded-full bg-gray-900 text-white text-[15px] font-semibold active:scale-95 transition-transform"
                >
                  Keep playing
                </button>
                <button onClick={onClose} className="w-full max-w-xs min-h-[48px] rounded-full border border-gray-300 text-gray-900 text-[15px] font-semibold active:scale-95 transition-transform">
                  Back to favours
                </button>
              </>
            ) : (
              <>
                <p className="text-2xl font-bold text-gray-900">All judged</p>
                <p className="text-sm text-gray-400">No proofs to judge right now. Complete some favours and come back.</p>
                <button onClick={onClose} className="w-full max-w-xs min-h-[48px] rounded-full bg-gray-900 text-white text-[15px] font-semibold active:scale-95 transition-transform">
                  Back to favours
                </button>
              </>
            )}
          </div>
        ) : (
          <>
            {/* Next card peeking behind */}
            {cards[1] && <div className="absolute inset-x-8 top-3 bottom-6 rounded-3xl bg-white border border-gray-200" />}

            <div
              className="absolute inset-x-5 top-1 bottom-4 rounded-3xl bg-white border border-gray-200 shadow-lg overflow-hidden flex flex-col select-none touch-pan-y"
              style={{ transform: `translateX(${dx}px) rotate(${tilt}deg)`, transition: dragging.current ? "none" : "transform 130ms ease-out" }}
              onTouchStart={onTouchStart}
              onTouchMove={onTouchMove}
              onTouchEnd={onTouchEnd}
            >
              {/* The claimed favour */}
              <div className="px-5 pt-5 pb-3">
                <div className="flex items-center gap-2 mb-1.5">
                  <CategoryIcon category={card.category} size={14} />
                  <span className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">the favour</span>
                </div>
                <p className="text-[15px] font-semibold text-gray-900 leading-snug line-clamp-3">{card.description}</p>
              </div>
              {/* The proof */}
              <div className="flex-1 relative bg-gray-100 min-h-0">
                {card.proofImageUrl ? (
                  <img src={card.proofImageUrl} alt="Proof" className="absolute inset-0 w-full h-full object-cover" draggable={false} />
                ) : (
                  // A TEXT card: the answer IS the proof, so it is the card's body,
                  // not a caption over a photo. Real text proofs and AI-made decoys
                  // share this layout, so the format gives nothing away.
                  <div className="absolute inset-0 flex items-center px-6">
                    <p className="text-[19px] leading-snug font-medium text-gray-900 break-words">&ldquo;{card.proofNote}&rdquo;</p>
                  </div>
                )}
                {card.proofImageUrl && card.proofNote && (
                  <div className="absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/80 to-transparent px-4 pt-8 pb-3">
                    <p className="text-[12px] text-white/90 line-clamp-2">&ldquo;{card.proofNote}&rdquo;</p>
                  </div>
                )}
                {/* Swipe lean stamps */}
                {leanReal && (
                  <div className="absolute top-4 left-4 rotate-[-12deg] border-4 border-green-500 text-green-500 font-black text-2xl px-3 py-1 rounded-xl bg-black/30">REAL</div>
                )}
                {leanNot && (
                  <div className="absolute top-4 right-4 rotate-[12deg] border-4 border-red-500 text-red-500 font-black text-2xl px-3 py-1 rounded-xl bg-black/30">NOT</div>
                )}
              </div>
            </div>

            {/* Verdict flash */}
            {flash && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <div className={`px-6 py-4 rounded-2xl text-center ${flash.correct ? "bg-green-500" : "bg-red-500"}`}>
                  <p className="text-white font-black text-xl">{flash.correct ? "Called it" : flash.isMatch ? "It matched" : "Wrong favour"}</p>
                  {flash.decoy && <p className="text-white text-[13px] font-semibold mt-1">AI-made decoy</p>}
                  {flash.points > 0 && <p className="text-white/90 text-sm font-semibold">+{flash.points} pt</p>}
                </div>
              </div>
            )}
          </>
        )}
            {/* The goal moment: ten verdicts today, from the server's count. */}
            {goalMoment && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-gray-50/90 jury-goal" role="status">
                <style>{`@keyframes juryGoalIn{from{opacity:0;transform:scale(1.25) rotate(-8deg)}to{opacity:1;transform:scale(1) rotate(-6deg)}}.jury-goal>div{animation:juryGoalIn .28s ease-out both}@media (prefers-reduced-motion: reduce){.jury-goal>div{animation:none;transform:rotate(-6deg)}}`}</style>
                <div className="rounded-2xl bg-white px-7 py-5 text-center" style={{ transform: "rotate(-6deg)", border: "5px solid #111827" }}>
                  <p className="text-[13px] font-bold tracking-widest text-gray-500">TODAY</p>
                  <p className="text-[52px] font-black leading-none text-gray-900 tabular-nums">{goalMoment.today}/{goalMoment.goal}</p>
                  <p className="mt-1 text-[15px] font-bold text-gray-900">{goalMoment.streak >= 2 ? `${goalMoment.streak} days in a row` : "Day one"}</p>
                </div>
              </div>
            )}
      </div>

      {/* Verdict buttons */}
      {card && !loading && !showIntro && (
        <div className="flex items-center justify-center gap-10 pb-8 pt-2" style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 32px)" }}>
          <button onClick={() => vote(false)} aria-label="Doesn't match" className="w-16 h-16 rounded-full bg-white border-2 border-red-200 shadow-sm flex items-center justify-center active:scale-90 transition-transform">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#dc2626" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
          </button>
          <p className="text-[11px] text-gray-400 max-w-[90px] text-center leading-tight">{card?.proofImageUrl === null ? "Does this answer prove this favour?" : "Does the photo prove this favour?"}</p>
          <button onClick={() => vote(true)} aria-label="Matches" className="w-16 h-16 rounded-full bg-white border-2 border-green-200 shadow-sm flex items-center justify-center active:scale-90 transition-transform">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#16a34a" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
          </button>
        </div>
      )}
    </div>
  );
}
