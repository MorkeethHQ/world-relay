"use client";

import { usePathname, useRouter } from "next/navigation";

// The fixed text-only navigation shown on the approved campaign screens.
const ROUTES = [
  { value: "/", label: "Discover" },
  { value: "/history", label: "History" },
  { value: "/dashboard", label: "Profile" },
];

export function BottomNav() {
  const pathname = usePathname();
  const router = useRouter();
  const activeValue = ROUTES.find((r) =>
    r.value === "/" ? pathname === "/" || pathname.startsWith("/project") || pathname === "/apps" || pathname === "/board" : pathname.startsWith(r.value)
  )?.value ?? "/";

  return (
    <nav
      className="fixed bottom-0 left-0 right-0 z-50 bg-white"
      style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)", borderTop: "1px solid var(--favour-border)", fontFamily: "var(--favour-font)" }}
      role="navigation"
      aria-label="Main navigation"
    >
      <div className="flex items-stretch w-full max-w-lg mx-auto">
        {ROUTES.map((route) => {
          const active = route.value === activeValue;
          return (
            <button
              key={route.value}
              onClick={() => {
                if (active) window.dispatchEvent(new CustomEvent("favour:nav-reselect", { detail: route.value }));
                router.push(route.value);
              }}
              className={`flex-1 min-w-0 flex flex-col items-center justify-center gap-1 min-h-[56px] px-0.5 ${active ? "bg-white text-black" : "bg-white text-black opacity-50"}`}
              style={{ borderRadius: 0, background: "#fff", color: active ? "var(--favour-ink)" : "var(--favour-muted)" }}
              aria-label={route.label}
              aria-current={active ? "page" : undefined}
            >
              <span className="w-full truncate text-center text-[11px] leading-none font-semibold">{route.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
