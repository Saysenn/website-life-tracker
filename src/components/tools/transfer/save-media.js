/** Photos and videos: the only files a phone's gallery takes. */
export const isMedia = (file) => /^(image|video)\//.test(file?.type ?? "");

/** Above this, holding every file in memory for the share sheet is not safe on a phone. */
export const SHARE_LIMIT = 400 * 1024 ** 2;

const isApple = () =>
  /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/**
 * How this device gets a file into its gallery.
 * "share": iPhone and iPad only save to Photos through the share sheet ("Save Image").
 * "download": Android puts downloaded photos and videos in the gallery by itself, as long as they are not zipped.
 */
export function galleryMode() {
  if (!isApple()) return "download";
  try {
    const probe = new File([new Uint8Array(1)], "probe.png", { type: "image/png" });
    return navigator.canShare?.({ files: [probe] }) ? "share" : "download";
  } catch {
    return "download";
  }
}

/** Fetches each file whole, so they can be handed to the share sheet. */
export async function loadMedia(files, urlOf, onProgress) {
  const loaded = [];
  for (const file of files) {
    const response = await fetch(urlOf(file), { cache: "no-store" });
    if (!response.ok) throw new Error(`Could not load ${file.name}`);
    loaded.push(new File([await response.blob()], file.name, { type: file.type }));
    onProgress?.(loaded.length);
  }
  return loaded;
}

/**
 * Opens the share sheet. Resolves "shared", "cancelled" when the sheet was closed,
 * or "blocked" when the browser wants a fresh tap first (loading took too long).
 */
export async function shareMedia(files) {
  try {
    await navigator.share({ files });
    return "shared";
  } catch (error) {
    if (error.name === "AbortError") return "cancelled";
    if (error.name === "NotAllowedError") return "blocked";
    throw error;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One download per file, never a zip, spaced out so the browser does not drop any. */
export async function downloadEach(files, urlOf) {
  for (const [index, file] of files.entries()) {
    if (index) await wait(450);
    const link = document.createElement("a");
    link.href = urlOf(file);
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
  }
}
