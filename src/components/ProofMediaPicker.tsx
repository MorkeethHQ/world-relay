"use client";
import { useEffect, useRef } from "react";
import { mountProofMediaPicker } from "@/lib/proof-media-picker";
import type { ProofMedia } from "@/lib/proof-media";

export function ProofMediaPicker({ images, onChange, onBusyChange, maxPhotos }: {
  images: ProofMedia[];
  onChange: (images: ProofMedia[]) => void;
  onBusyChange: (busy: boolean) => void;
  maxPhotos: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const current = useRef({ images, onChange, onBusyChange });
  current.current = { images, onChange, onBusyChange };
  const picker = useRef<ReturnType<typeof mountProofMediaPicker> | null>(null);
  useEffect(() => {
    if (!host.current) return;
    const mounted = mountProofMediaPicker(host.current, {
      getImages: () => current.current.images,
      onChange: next => current.current.onChange(next),
      onBusyChange: busy => current.current.onBusyChange(busy),
      maxPhotos,
    });
    picker.current = mounted;
    return () => { mounted.dispose(); picker.current = null; };
  }, [maxPhotos]);
  useEffect(() => { picker.current?.refresh(); }, [images]);
  return <div ref={host} />;
}
