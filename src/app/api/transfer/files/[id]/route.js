import { NextResponse } from "next/server";
import { route } from "@/lib/transfer/access";
import { INLINE_TYPES } from "@/lib/transfer/constants";
import { notifyAdmin } from "@/lib/transfer/notify";
import { canDelete, canRead, canUpload } from "@/lib/transfer/permissions";
import { scrubbedFile } from "@/lib/transfer/scrub";
import { completeFile, deleteFile, getFile, receivedParts } from "@/lib/transfer/store";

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
      received: file.status === "ready" ? [] : await receivedParts(file.id),
    });
  }
  await canRead(file);
  const inline = request.nextUrl.searchParams.get("inline") === "1" && INLINE_TYPES.includes(file.type);
  const { body, size } = await scrubbedFile(file);
  return new Response(body, {
    headers: {
      "Content-Type": inline ? file.type : "application/octet-stream",
      "Content-Length": String(size),
      "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", file.name),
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
