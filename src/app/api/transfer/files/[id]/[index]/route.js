import { NextResponse } from "next/server";
import { HttpError, route } from "@/lib/transfer/access";
import { CHUNK_SIZE } from "@/lib/transfer/constants";
import { canUpload } from "@/lib/transfer/permissions";
import { spendRelay } from "@/lib/transfer/relay";
import { getFile, putChunk } from "@/lib/transfer/store";

export const dynamic = "force-dynamic";

export const PUT = route(async (request, { params }) => {
  const { id, index } = await params;
  const length = Number(request.headers.get("content-length"));
  if (length > CHUNK_SIZE) throw new HttpError(413, "That part is too large.");
  // The checks run while the part is still arriving, so they add no time of their own.
  const allowed = getFile(id).then(async (file) => {
    await canUpload(file);
    return file;
  });
  const [file, data] = await Promise.all([allowed, request.arrayBuffer()]);
  await spendRelay(data.byteLength);
  await putChunk(file, Number(index), new Uint8Array(data));
  return NextResponse.json({ ok: true });
});
