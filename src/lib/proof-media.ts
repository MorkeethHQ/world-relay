/** Browser-only preparation. Nothing is uploaded or verified here. */
export interface ProofMedia {
  base64: string;
  preview: string;
  isVideo: boolean;
  sourceName?: string;
  frameTime?: number;
}

export function prepareProofMedia(file: File, signal?: AbortSignal, timeoutMs = 12000): Promise<ProofMedia> {
  return new Promise((resolve, reject) => {
    const isVideo = file.type.startsWith("video/");
    if (!isVideo && !file.type.startsWith("image/")) {
      reject(new Error("Choose a photo or video file. Your note and selected photos are unchanged."));
      return;
    }
    if (!file.size) {
      reject(new Error("This file is empty. Choose another file; your draft is unchanged."));
      return;
    }
    if (signal?.aborted) { reject(new DOMException("Selection cancelled", "AbortError")); return; }
    const url = URL.createObjectURL(file);
    let image: HTMLImageElement | null = null;
    let video: HTMLVideoElement | null = null;
    let settled = false;
    let frameTime = 0;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (image) { image.onload = null; image.onerror = null; image.src = ""; }
      if (video) {
        video.onloadedmetadata = null; video.onloadeddata = null; video.onseeked = null; video.onerror = null;
        video.pause(); video.removeAttribute("src"); video.load();
      }
      URL.revokeObjectURL(url);
    };
    const fail = (message: string | DOMException) => {
      if (settled) return;
      settled = true; cleanup(); reject(typeof message === "string" ? new Error(message) : message);
    };
    const abort = () => fail(new DOMException("Selection cancelled", "AbortError"));
    const timer = setTimeout(() => fail("This file took too long to open. Retry or choose another; your draft is unchanged."), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    const capture = (source: CanvasImageSource, width: number, height: number) => {
      if (settled) return;
      try {
        if (!width || !height) throw new Error("No image could be read from this file.");
        const scale = Math.min(1, 1200 / Math.max(width, height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Photo preparation is unavailable in this browser.");
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        const preview = canvas.toDataURL("image/jpeg", isVideo ? 0.85 : 0.8);
        const base64 = preview.split(",")[1];
        if (!base64 || !preview.startsWith("data:image/jpeg;")) throw new Error("The photo could not be prepared.");
        settled = true; cleanup();
        resolve({ base64, preview, isVideo, sourceName: file.name, ...(isVideo ? { frameTime } : {}) });
      } catch (error) {
        fail(`${error instanceof Error ? error.message : "This file could not be opened."} Choose another file; your draft is unchanged.`);
      }
    };
    if (isVideo) {
      video = document.createElement("video");
      video.preload = "auto"; video.muted = true; video.playsInline = true;
      const readFrame = () => {
        if (video && video.readyState >= 2 && Math.abs(video.currentTime - frameTime) < 0.05) {
          capture(video, video.videoWidth, video.videoHeight);
        }
      };
      video.onloadedmetadata = () => {
        if (!video || Number.isNaN(video.duration) || video.duration <= 0) {
          fail("A still could not be read from this video. Retry or choose a photo; your draft is unchanged."); return;
        }
        // Some valid recordings have no finite duration metadata. Use their first decoded frame.
        frameTime = Number.isFinite(video.duration) ? Math.min(0.5, Math.max(0, video.duration - 0.01)) : 0;
        video.currentTime = frameTime;
      };
      video.onloadeddata = readFrame;
      video.onseeked = readFrame;
      video.onerror = () => fail("This video could not be opened. Retry or choose a photo; your draft is unchanged.");
      video.src = url;
    } else {
      image = new Image();
      image.onload = () => { if (image) capture(image, image.naturalWidth, image.naturalHeight); };
      image.onerror = () => fail("This photo could not be opened. Retry or choose another; your draft is unchanged.");
      image.src = url;
    }
  });
}
