"use client";

import { ReactNode } from "react";
import { MiniKitProvider as WMiniKitProvider } from "@worldcoin/minikit-js/provider";
import { worldAppId } from "./world-app-link";

export function MiniKitProvider({ children }: { children: ReactNode }) {
  return (
    <WMiniKitProvider props={{ appId: worldAppId() }}>
      {children}
    </WMiniKitProvider>
  );
}
