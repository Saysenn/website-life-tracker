import { NextResponse } from "next/server";
import { HttpError, route } from "@/lib/transfer/access";
import { PREVIEW_REDIRECT_SECONDS, downloadLink } from "@/lib/transfer/bucket";
import { INLINE_TYPES } from "@/lib/transfer/constants";
import { notifyAdmin } from "@/lib/transfer/notify";
import { canDelete, canRead, canUpload } from "@/lib/transfer/permissions";
import { spendRelay } from "@/lib/transfer/relay";
import { scrubbedFile } from "@/lib/transfer/scrub";
import { completeFile, deleteFile, getFile, resumeUpload } from "@/lib/transfer/store";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const contentDisposition = (type, name) => {
  const ascii = name.replace(/[^\x20-\x7E]|["\\]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

export const GET = route(async (request, { params }) => {
  const file = await getFile((await params).id);
  // The uploader asking how far an upload got, to resume it after a lost connection or a reload.
  if (request.nextUrl.searchParams.get("parts") === "1") {
    await canUpload(file);
    return NextResponse.json({
      status: file.status,
      size: file.size,
      chunkSize: file.chunkSize,
      chunkCount: file.chunkCount,
      ...(await resumeUpload(file)),
    });
  }
  await canRead(file);
  const inline = request.nextUrl.searchParams.get("inline") === "1" && INLINE_TYPES.includes(file.type);
  const type = inline ? file.type : "application/octet-stream";
  const disposition = contentDisposition(inline ? "inline" : "attachment", file.name);
  if (file.uploadId) {
    if (file.status !== "ready") throw new HttpError(409, "That file is still uploading.");
    // Straight from storage: the bytes never pass through here.
    return new Response(null, {
      status: 302,
      headers: {
        Location: await downloadLink(file.id, { type, disposition }),
        "Cache-Control": inline ? `private, max-age=${PREVIEW_REDIRECT_SECONDS}` : "private, no-store",
      },
    });
  }
  await spendRelay(file.size);
  const { body, size } = await scrubbedFile(file);
  return new Response(body, {
    headers: {
      "Content-Type": type,
      "Content-Length": String(size),
      "Content-Disposition": disposition,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      // A stored file never changes, so the browser keeps previews for a day instead of pulling them through
      // the server on every view. Vercel bills those bytes as Fast Origin Transfer.
      "Cache-Control": inline ? "private, max-age=86400, immutable" : "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

export const POST = route(async (request, { params }) => {
  const file = await getFile((await params).id);
  await canUpload(file);
  const { chat, message } = await completeFile(file);
  if (file.sender === "guest") notifyAdmin({ type: "file", chat, name: file.name, size: file.size });
  return NextResponse.json(message);
});

export const DELETE = route(async (request, { params }) => {
  const file = await getFile((await params).id);
  await canDelete(file);
  await deleteFile(file);
  return NextResponse.json({ ok: true });
});
