"use client";

import { Zip, ZipPassThrough } from "fflate";
import { toast } from "sonner";
import { formatBytes } from "@/lib/tools/files";
import { call } from "./api";

/** Pieces are handed to the browser as Blobs this big, which it can keep on disk instead of in memory. */
const PIECE_BYTES = 16 * 1024 * 1024;

function save(href, name) {
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

async function build(files, onProgress) {
  const pieces = [];
  let pending = [];
  let pendingBytes = 0;
  let failed = null;
  const flush = () => {
    if (pendingBytes) pieces.push(new Blob(pending));
    pending = [];
    pendingBytes = 0;
  };
  const zip = new Zip((error, data) => {
    if (error) failed = error;
    else if (data.length) {
      pending.push(data);
      pendingBytes += data.length;
      if (pendingBytes >= PIECE_BYTES) flush();
    }
  });

  let loaded = 0;
  for (const file of files) {
    const response = await fetch(`/api/transfer/files/${file.id}`, { cache: "no-store" });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `Could not load ${file.path}`);
    }
    const entry = new ZipPassThrough(file.path);
    entry.mtime = new Date(file.createdAt);
    zip.add(entry);
    const reader = response.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      entry.push(value ?? new Uint8Array(0), done);
      if (failed) throw failed;
      if (done) break;
      loaded += value.length;
      onProgress(loaded);
    }
  }
  zip.end();
  if (failed) throw failed;
  flush();
  return new Blob(pieces, { type: "application/zip" });
}

let busy = false;

/**
 * Downloads a zip. Files in the storage bucket are zipped here in the browser, so they never pass through
 * the server; when every file is in the database the server streams the zip as it always did.
 */
export async function downloadZip(url) {
  if (busy) return toast("A zip is already being made");
  busy = true;
  const id = toast.loading("Preparing your zip");
  try {
    const { name, files, stream } = await call(`${url}${url.includes("?") ? "&" : "?"}list=1`, { method: "GET" });
    if (stream) {
      save(url, "");
      toast.success("Downloading your zip", { id });
      return;
    }
    const total = files.reduce((sum, file) => sum + file.size, 0);
    let shown = 0;
    const blob = await build(files, (loaded) => {
      if (Date.now() - shown < 300) return;
      shown = Date.now();
      toast.loading(`Making your zip: ${formatBytes(loaded)} of ${formatBytes(total)}`, { id, description: "Keep this page open." });
    });
    const href = URL.createObjectURL(blob);
    save(href, name);
    setTimeout(() => URL.revokeObjectURL(href), 10 * 60 * 1000);
    toast.success("Your zip is ready", { id, description: formatBytes(blob.size) });
  } catch (error) {
    toast.error(error.message || "Could not make the zip", { id, description: undefined });
  } finally {
    busy = false;
  }
}
