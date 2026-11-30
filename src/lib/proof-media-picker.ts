import { prepareProofMedia, type ProofMedia } from "./proof-media";

interface PickerOptions {
  getImages: () => ProofMedia[];
  onChange: (images: ProofMedia[]) => void;
  onBusyChange: (busy: boolean) => void;
  maxPhotos: number;
}

/** A small DOM-owned island, mounted by ProofMediaPicker; no network calls. */
export function mountProofMediaPicker(container: HTMLElement, options: PickerOptions) {
  let active = true;
  let pending: AbortController | null = null;
  let retryFile: File | null = null;
  let retryIndex: number | null = null;
  let error = "";
  let status = "";
  let replacing: number | null = null;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  const button = (text: string, run: () => void, disabled = false) => {
    const b = el("button", text); b.type = "button"; b.disabled = disabled; b.onclick = run; return b;
  };
  const library = el("input"); library.type = "file"; library.accept = "image/*,video/*";
  library.hidden = true; library.setAttribute("aria-label", "Choose proof from library");
  const camera = el("input"); camera.type = "file"; camera.accept = "image/*"; camera.capture = "environment";
  camera.setAttribute("capture", "environment");
  camera.hidden = true; camera.setAttribute("aria-label", "Take proof photo");
  async function load(file: File, index: number | null) {
    if (!active || pending) return;
    if (index === null && options.getImages().length >= options.maxPhotos) return;
    const operation = new AbortController(); pending = operation;
    retryFile = file; retryIndex = index; error = "";
    status = file.type.startsWith("video/") ? "Preparing one still from your video…" : "Opening your photo…";
    options.onBusyChange(true); render();
    try {
      const prepared = await prepareProofMedia(file, operation.signal);
      if (!active || pending !== operation) return;
      const images = [...options.getImages()];
      if (index !== null) {
        if (!images[index]) throw new Error("That photo changed. Choose the photo again; your draft is unchanged.");
        images[index] = prepared;
      } else if (images.length < options.maxPhotos) images.push(prepared);
      else throw new Error("The photo limit was reached. Remove a photo before adding another.");
      options.onChange(images);
      status = prepared.isVideo ? `Still prepared at ${prepared.frameTime?.toFixed(2)}s. Only this image, not the video, will be sent after consent.` : "Photo ready to preview.";
      retryFile = null;
    } catch (reason) {
      if (!active || pending !== operation) return;
      if (reason instanceof DOMException && reason.name === "AbortError") {
        status = "Selection cancelled. Your note and earlier photos are unchanged."; retryFile = null;
      } else {
        status = ""; error = reason instanceof Error ? reason.message : "This file could not be opened. Your draft is unchanged.";
      }
    } finally {
      if (active && pending === operation) {
        pending = null; options.onBusyChange(false); render();
      }
    }
  }
  const selected = (input: HTMLInputElement) => {
    const file = input.files?.[0]; const index = replacing; replacing = null; input.value = "";
    if (file) void load(file, index);
  };
  library.onchange = () => selected(library); camera.onchange = () => selected(camera);
  const cancelled = () => { replacing = null; };
  library.addEventListener("cancel", cancelled); camera.addEventListener("cancel", cancelled);
  function render() {
    if (!active) return;
    // Rebuilding this DOM island must not send keyboard users back to the page body.
    const detailsOpen = container.querySelector("details")?.open === true;
    const focused = document.activeElement;
    const label = focused?.tagName === "BUTTON" && container.contains(focused) ? focused.textContent : null;
    const position = label === null ? -1 : Array.from(container.querySelectorAll("button"))
      .filter(control => control.textContent === label).indexOf(focused as HTMLButtonElement);
    container.replaceChildren(); container.className = "proof-media-picker";
    container.append(library, camera);
    const images = options.getImages();
    const heading = el("p", images.length ? `Your photos · ${images.length}/${options.maxPhotos}` : "Your photo"); heading.className = "proof-media-heading"; container.append(heading);
    const list = el("div"); list.className = "proof-media-list";
    images.forEach((image, index) => {
      const item = el("figure");
      const preview = el("img"); preview.src = image.preview; preview.alt = `Selected proof ${index + 1}`;
      const caption = el("figcaption", image.isVideo ? `Still from video · ${image.frameTime === undefined ? "not the video" : `${image.frameTime.toFixed(2)}s`}` : `Photo ${index + 1}`);
      const actions = el("div"); actions.className = "proof-media-actions";
      const replace = button("", () => { replacing = index; library.click(); }, !!pending);
      replace.className = "proof-media-replace"; replace.setAttribute("aria-label", `Replace photo ${index + 1}`); replace.append(preview);
      actions.append(button("Remove", () => {
        const next = options.getImages().filter((_, i) => i !== index); options.onChange(next); error = ""; retryFile = null; status = "Photo removed. Your note is unchanged."; render();
      }, !!pending));
      item.append(replace, caption, actions); list.append(item);
    });
    container.append(list);
    if (images.length < options.maxPhotos) {
      const choices = el("div"); choices.className = "proof-media-actions";
      const add = button(images.length ? "Add another photo" : "Add a photo", () => { replacing = null; library.click(); }, !!pending);
      add.className = "proof-media-add"; choices.append(add);
      container.append(choices);
    }
    const details = el("details"); details.className = "proof-media-details"; details.open = detailsOpen;
    details.append(el("summary", "Camera and photo details"));
    if (images.length < options.maxPhotos) details.append(button("Take a photo", () => { replacing = null; camera.click(); }, !!pending));
    const help = el("p", `Up to ${options.maxPhotos} photos. A video becomes one still image, not an uploaded video. Tap a selected photo to replace it. Your note stays here if a file fails.`); help.className = "proof-media-help"; details.append(help); container.append(details);
    if (status) { const message = el("p", status); message.setAttribute("role", "status"); container.append(message); }
    if (error) {
      const message = el("p", error); message.setAttribute("role", "alert"); container.append(message);
      if (retryFile) container.append(button("Retry this file", () => { if (retryFile) void load(retryFile, retryIndex); }));
    }
    if (pending) container.append(button("Cancel processing", () => pending?.abort()));
    if (label !== null) {
      const controls = Array.from(container.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
      const matching = controls.filter(control => control.textContent === label);
      const next = matching[Math.min(position, matching.length - 1)] || controls[0];
      next?.focus({ preventScroll: true });
    }
  }
  render();
  return {
    refresh: render,
    dispose() { active = false; pending?.abort(); pending = null; options.onBusyChange(false); container.replaceChildren(); },
  };
}
