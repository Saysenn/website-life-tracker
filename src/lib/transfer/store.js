import "server-only";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, max, sql, sum } from "drizzle-orm";
import { db } from "@/db";
import { transferChats, transferChunks, transferFiles, transferLink, transferMessages } from "@/db/schema";
import { HttpError } from "./access";
import {
  BUCKET_PART_SIZE,
  bucketLimitBytes,
  bucketOn,
  finishUpload,
  partLinks,
  readStored,
  removeStored,
  startUpload,
  storedSize,
  uploadedParts,
} from "./bucket";
import {
  CHUNK_SIZE,
  GUEST_QUOTA_BYTES,
  MAX_MESSAGE,
  MAX_NAME,
  ONLINE_MS,
  RETENTION_MS,
  TRASH_MS,
  TYPING_MS,
  refusal,
} from "./constants";
import { hashToken, randomId, sameText, seal, sealText, selfToken, unseal, unsealText } from "./crypto";
import { assertRelay, pruneRelay } from "./relay";
import { autoDeleteOn, expiryOf, rememberAutoDelete } from "./settings";

const STARTS_PER_HOUR = 5;
const MESSAGES_PER_MINUTE = 30;
// Five files send at once, and failed ones keep their parts on the server so a retry resumes them.
const OPEN_UPLOADS = 30;

const live = isNull(transferChats.deletedAt);
const peerOf = (role) => (role === "admin" ? "guest" : "admin");
const expiresOf = (chat, on) => expiryOf(chat.createdAt, on);

export function cleanText(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .trim()
    .slice(0, max);
}

function cleanFileName(value) {
  const name = String(value ?? "")
    .replace(/[\u0000-\u001F\u007F/\\]/g, "")
    .trim()
    .slice(-200);
  return name || "file";
}

function cleanType(value) {
  const type = String(value ?? "").toLowerCase();
  return /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type.slice(0, 120) : "application/octet-stream";
}

/* Link */

export async function getLinkKey() {
  const row = await db.query.transferLink.findFirst({ where: eq(transferLink.id, 1) });
  if (row) return row.key;
  return rotateLinkKey();
}

export async function rotateLinkKey() {
  const key = randomId(18);
  await db
    .insert(transferLink)
    .values({ id: 1, key, rotatedAt: Date.now() })
    .onConflictDoUpdate({ target: transferLink.id, set: { key, rotatedAt: Date.now() } });
  return key;
}

export async function linkMatches(key) {
  return typeof key === "string" && key.length > 0 && sameText(await getLinkKey(), key);
}

/* Settings */

export { autoDeleteOn };

export async function setAutoDelete(on) {
  await getLinkKey();
  await db.update(transferLink).set({ autoDelete: Boolean(on) }).where(eq(transferLink.id, 1));
  rememberAutoDelete(Boolean(on));
  if (on) await purgeExpired({ force: true });
}

/*
 * Cleanup: with auto-delete on, a chat and everything in it is deleted 7 days after it started.
 * A chat the admin deleted sits in Recently deleted for 30 days, then goes for good.
 */

let lastPurge = 0;

export async function purgeExpired({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastPurge < 60_000) return;
  lastPurge = now;
  try {
    await purge(now);
  } catch (error) {
    // Storage is down: the rows stay, so the next round tries again. The page asking must still load.
    if (!(error instanceof HttpError)) throw error;
    console.error("File transfer cleanup will retry", error.message);
  }
}

async function purge(now) {
  await pruneRelay();

  if (await autoDeleteOn()) {
    const expired = await db
      .select({ id: transferChats.id })
      .from(transferChats)
      .where(lt(transferChats.createdAt, now - RETENTION_MS));
    if (expired.length) await deleteChats(expired.map((chat) => chat.id));
  }

  const trashed = await db
    .select({ id: transferChats.id })
    .from(transferChats)
    .where(lt(transferChats.deletedAt, now - TRASH_MS));
  if (trashed.length) await deleteChats(trashed.map((chat) => chat.id));

  const stale = await db
    .select({ id: transferFiles.id })
    .from(transferFiles)
    .where(and(eq(transferFiles.status, "uploading"), lt(transferFiles.createdAt, now - 6 * 60 * 60 * 1000)));
  if (stale.length) await deleteFileRows(stale.map((file) => file.id));
}

async function deleteFileRows(ids) {
  if (!ids.length) return;
  const stored = await db
    .select({ id: transferFiles.id, uploadId: transferFiles.uploadId, status: transferFiles.status })
    .from(transferFiles)
    .where(and(inArray(transferFiles.id, ids), isNotNull(transferFiles.uploadId)));
  // The bucket first: if it fails the rows are still here to try again, and no file is left behind unseen.
  for (let at = 0; at < stored.length; at += 10) {
    await Promise.all(
      stored.slice(at, at + 10).map((file) => removeStored(file.id, file.uploadId, file.status === "uploading")),
    );
  }
  await db.delete(transferChunks).where(inArray(transferChunks.fileId, ids));
  await db.delete(transferFiles).where(inArray(transferFiles.id, ids));
}

async function deleteChats(ids) {
  const files = await db.select({ id: transferFiles.id }).from(transferFiles).where(inArray(transferFiles.chatId, ids));
  await deleteFileRows(files.map((file) => file.id));
  await db.delete(transferMessages).where(inArray(transferMessages.chatId, ids));
  await db.delete(transferChats).where(inArray(transferChats.id, ids));
}

/** Moves a chat to Recently deleted. Nothing is removed until it has been there 30 days. */
export async function deleteChat(id) {
  await db
    .update(transferChats)
    .set({ deletedAt: Date.now(), adminTypingAt: null, guestTypingAt: null })
    .where(and(eq(transferChats.id, String(id)), live));
}

/** Brings a chat back from Recently deleted, exactly as it was. */
export async function restoreChat(id) {
  const chat = await findChat(id, { deleted: true });
  await db.update(transferChats).set({ deletedAt: null }).where(eq(transferChats.id, chat.id));
  return chat;
}

/** Removes a chat in Recently deleted for good, with every message and file in it. */
export async function deleteChatForever(id) {
  const chat = await findChat(id, { deleted: true });
  await deleteChats([chat.id]);
}

/* Chats */

async function findChat(id, { deleted = false } = {}) {
  const chat = await db.query.transferChats.findFirst({
    where: and(eq(transferChats.id, String(id)), deleted ? isNotNull(transferChats.deletedAt) : live),
  });
  const expires = chat && expiresOf(chat, await autoDeleteOn());
  if (!chat || (expires && expires < Date.now())) throw new HttpError(404, "This chat no longer exists.");
  return chat;
}

export async function getChat(id) {
  return findChat(id);
}

export async function startChat({ name, ip, location, userAgent }) {
  const cleanName = cleanText(name, MAX_NAME);
  if (!cleanName) throw new HttpError(400, "Tell us your name first.");

  const now = Date.now();
  const [recent] = await db
    .select({ total: count() })
    .from(transferChats)
    .where(and(eq(transferChats.ip, ip), gt(transferChats.createdAt, now - 60 * 60 * 1000)));
  if (recent.total >= STARTS_PER_HOUR) throw new HttpError(429, "Too many new chats from your network. Try again in an hour.");

  const token = randomId(32);
  const [chat] = await db
    .insert(transferChats)
    .values({
      id: randomId(12),
      name: cleanName,
      tokenHash: hashToken(token),
      ip,
      location,
      userAgent,
      createdAt: now,
      activeAt: now,
      guestSeenAt: now,
    })
    .returning();
  return { chat, token };
}

const AGENT_CHAT_NAME = "Grok";

/** The chat where the assistant's own files and notes land. Made again after each cleanup. */
export async function agentChat() {
  const now = Date.now();
  const fresh = (await autoDeleteOn()) ? gt(transferChats.createdAt, now - RETENTION_MS) : undefined;
  const existing = await db.query.transferChats.findFirst({
    where: and(eq(transferChats.ip, "agent"), live, fresh),
    orderBy: desc(transferChats.createdAt),
  });
  if (existing) return { chat: existing, created: false };
  const [chat] = await db
    .insert(transferChats)
    .values({
      id: randomId(12),
      name: AGENT_CHAT_NAME,
      tokenHash: hashToken(randomId(32)),
      ip: "agent",
      location: "AI assistant",
      userAgent: "Grok via MCP",
      createdAt: now,
      activeAt: now,
      guestSeenAt: now,
    })
    .returning();
  return { chat, created: true };
}

export const SELF_IP = "self";
const SELF_CHAT_NAME = "Me";

/**
 * Your own chat, for sending things to the admin from any device after signing in.
 * One chat for every device; each sign in records which device it was.
 * Made again after each cleanup, like the Grok chat.
 */
export async function openSelfChat({ ip, location, userAgent }) {
  const now = Date.now();
  const fresh = (await autoDeleteOn()) ? gt(transferChats.createdAt, now - RETENTION_MS) : undefined;
  const device = { location: [ip, location].filter(Boolean).join(" · ") || null, userAgent };
  const existing = await db.query.transferChats.findFirst({
    where: and(eq(transferChats.ip, SELF_IP), live, fresh),
    orderBy: desc(transferChats.createdAt),
  });
  if (existing) {
    const [chat] = await db
      .update(transferChats)
      .set(device)
      .where(eq(transferChats.id, existing.id))
      .returning();
    return { chat, token: selfToken(chat.id) };
  }
  const id = randomId(12);
  const [chat] = await db
    .insert(transferChats)
    .values({
      id,
      name: SELF_CHAT_NAME,
      tokenHash: hashToken(selfToken(id)),
      ip: SELF_IP,
      ...device,
      createdAt: now,
      activeAt: now,
      guestSeenAt: now,
    })
    .returning();
  return { chat, token: selfToken(id) };
}

export async function setBlocked(id, blocked) {
  await getChat(id);
  await db.update(transferChats).set({ blocked: Boolean(blocked) }).where(eq(transferChats.id, id));
}

function chatView(chat, role, on) {
  const base = {
    id: chat.id,
    name: chat.name,
    blocked: chat.blocked,
    createdAt: chat.createdAt,
    expiresAt: expiresOf(chat, on),
  };
  if (role !== "admin") return base;
  return { ...base, ip: chat.ip, location: chat.location, userAgent: chat.userAgent };
}

function fileView(file, received) {
  if (!file) return null;
  return {
    id: file.id,
    name: file.name,
    type: file.type,
    size: file.size,
    status: file.status,
    sender: file.sender,
    progress: file.status === "ready" ? 1 : Math.min(1, (received ?? 0) / file.chunkCount),
  };
}

function messageView(message, filesById) {
  return {
    id: message.id,
    sender: message.sender,
    body: message.body ? unsealText(message.body) : null,
    file: message.fileId ? (fileView(filesById.get(message.fileId)) ?? { id: message.fileId, status: "removed" }) : null,
    createdAt: message.createdAt,
  };
}

/** The chat polls every second while a file arrives; asking the bucket that often would be waste. */
const PARTS_FRESH_MS = 3000;
const partsSeen = new Map();

async function bucketPartCount(file) {
  const seen = partsSeen.get(file.id);
  if (seen && Date.now() - seen.at < PARTS_FRESH_MS) return seen.total;
  const parts = await uploadedParts(file.id, file.uploadId).catch(() => null);
  const total = parts?.length ?? seen?.total ?? 0;
  if (partsSeen.size > 200) partsSeen.clear();
  partsSeen.set(file.id, { at: Date.now(), total });
  return total;
}

/** Parts received so far, by file id. */
async function progressOf(files) {
  const inBucket = files.filter((file) => file.uploadId);
  const [counts, totals] = await Promise.all([
    receivedCounts(files.filter((file) => !file.uploadId).map((file) => file.id)),
    Promise.all(inBucket.map(bucketPartCount)),
  ]);
  inBucket.forEach((file, at) => counts.set(file.id, totals[at]));
  return counts;
}

async function receivedCounts(fileIds) {
  if (!fileIds.length) return new Map();
  const rows = await db
    .select({ fileId: transferChunks.fileId, total: count() })
    .from(transferChunks)
    .where(inArray(transferChunks.fileId, fileIds))
    .groupBy(transferChunks.fileId);
  return new Map(rows.map((row) => [row.fileId, row.total]));
}

/**
 * One polling round. Marks this side as seen (and typing), advances the read
 * cursor when the page is visible, and returns everything after `after`.
 */
export async function syncChat(chat, role, { after = 0, known, typing = false, visible = true, touch = true } = {}) {
  const now = Date.now();
  const on = await autoDeleteOn();
  const cursor = Number.isInteger(after) && after > 0 ? after : 0;

  // Unsent messages leave no marker behind, so a client spots them by count:
  // when it holds a different number of messages up to its cursor than we do,
  // send the ids that still exist and it drops the rest.
  let ids;
  if (cursor > 0 && Number.isInteger(known)) {
    const kept = await db
      .select({ id: transferMessages.id })
      .from(transferMessages)
      .where(and(eq(transferMessages.chatId, chat.id), lte(transferMessages.id, cursor)));
    if (kept.length !== known) ids = kept.map((row) => row.id);
  }

  const messages = await db
    .select()
    .from(transferMessages)
    .where(and(eq(transferMessages.chatId, chat.id), gt(transferMessages.id, cursor)))
    .orderBy(asc(transferMessages.id))
    .limit(500);

  const files = await db.select().from(transferFiles).where(eq(transferFiles.chatId, chat.id));
  const filesById = new Map(files.map((file) => [file.id, file]));
  const peer = peerOf(role);
  const incomingFiles = files.filter((file) => file.status === "uploading" && file.sender === peer);
  const received = await progressOf(incomingFiles);

  const latestId = messages.at(-1)?.id ?? cursor;
  const mine = role === "admin" ? "admin" : "guest";
  const update = { [`${mine}SeenAt`]: now, [`${mine}TypingAt`]: typing ? now : null };
  if (visible && latestId > chat[`${mine}ReadId`]) update[`${mine}ReadId`] = latestId;
  if (touch) await db.update(transferChats).set(update).where(eq(transferChats.id, chat.id));

  return {
    chat: chatView(chat, role, on),
    peer: {
      online: now - (chat[`${peer}SeenAt`] ?? 0) < ONLINE_MS,
      typing: now - (chat[`${peer}TypingAt`] ?? 0) < TYPING_MS,
      readId: chat[`${peer}ReadId`],
      seenAt: chat[`${peer}SeenAt`],
    },
    messages: messages.map((message) => messageView(message, filesById)),
    ...(ids && { ids }),
    files: Object.fromEntries(files.map((file) => [file.id, file.status])),
    incoming: incomingFiles.map((file) => fileView(file, received.get(file.id))),
  };
}

async function addMessage(chat, sender, values) {
  const now = Date.now();
  const [message] = await db
    .insert(transferMessages)
    .values({ chatId: chat.id, sender, createdAt: now, ...values })
    .returning();
  await db
    .update(transferChats)
    .set({ activeAt: now, [`${sender}TypingAt`]: null })
    .where(eq(transferChats.id, chat.id));
  return message;
}

function assertOpen(chat, role) {
  if (role === "guest" && chat.blocked) throw new HttpError(403, "This chat was closed by the admin.");
}

export async function postMessage(chat, role, body, { max = MAX_MESSAGE } = {}) {
  assertOpen(chat, role);
  const text = cleanText(body, max);
  if (!text) throw new HttpError(400, "Type a message first.");

  if (role === "guest") {
    const [recent] = await db
      .select({ total: count() })
      .from(transferMessages)
      .where(and(eq(transferMessages.chatId, chat.id), gt(transferMessages.createdAt, Date.now() - 60_000)));
    if (recent.total >= MESSAGES_PER_MINUTE) throw new HttpError(429, "Slow down a little, then send again.");
  }

  const message = await addMessage(chat, role, { body: sealText(text) });
  return messageView(message, new Map());
}

/**
 * Takes back one of your own messages. The row is deleted outright, along with
 * its file and every part of it, so nothing says a message was ever there. The
 * chat's last-active time rolls back to whatever is left.
 */
export async function unsendMessage(chat, role, id) {
  const removed = await unsendMessages(chat, role, [id]);
  if (!removed) throw new HttpError(404, "That message is already gone.");
}

const MAX_BULK = 1000;

/**
 * Deletes many messages at once, the same way as unsending one. A guest can
 * only take back their own; the admin can clear anything in their chat.
 * Returns how many were removed (ids already gone are skipped quietly).
 */
export async function unsendMessages(chat, role, ids) {
  assertOpen(chat, role);
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BULK) throw new HttpError(400, "Invalid messages.");
  const messageIds = [...new Set(ids.map(Number))];
  if (!messageIds.every(Number.isSafeInteger)) throw new HttpError(400, "Invalid messages.");

  const rows = await db
    .select({ id: transferMessages.id, fileId: transferMessages.fileId })
    .from(transferMessages)
    .where(
      and(
        inArray(transferMessages.id, messageIds),
        eq(transferMessages.chatId, chat.id),
        role === "admin" ? undefined : eq(transferMessages.sender, role),
      ),
    );
  if (!rows.length) return 0;

  await deleteFileRows(rows.map((row) => row.fileId).filter(Boolean));
  await db.delete(transferMessages).where(
    inArray(
      transferMessages.id,
      rows.map((row) => row.id),
    ),
  );

  const [latest] = await db
    .select({ at: max(transferMessages.createdAt) })
    .from(transferMessages)
    .where(eq(transferMessages.chatId, chat.id));
  await db
    .update(transferChats)
    .set({ activeAt: latest?.at ?? chat.createdAt })
    .where(eq(transferChats.id, chat.id));
  return rows.length;
}

/* Files */

export async function createFile(chat, role, { name, size, type }) {
  assertOpen(chat, role);
  const bytes = Number(size);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new HttpError(400, "That file could not be read.");
  const refused = refusal({ name, type, size: bytes });
  if (refused) throw new HttpError(413, refused);

  const [open] = await db
    .select({ total: count() })
    .from(transferFiles)
    .where(and(eq(transferFiles.chatId, chat.id), eq(transferFiles.status, "uploading")));
  if (open.total >= OPEN_UPLOADS) throw new HttpError(429, "Wait for the current uploads to finish.");

  if (role === "guest") {
    const [used] = await db
      .select({ total: sum(transferFiles.size) })
      .from(transferFiles)
      .where(and(eq(transferFiles.chatId, chat.id), eq(transferFiles.sender, "guest")));
    if (Number(used.total ?? 0) + bytes > GUEST_QUOTA_BYTES) throw new HttpError(413, "This chat has reached its 3 GB limit.");
  }

  const id = randomId(16);
  // An empty file has no part to send to a bucket.
  const direct = bucketOn() && bytes > 0;
  let uploadId = null;
  if (direct) {
    const [stored] = await db
      .select({ total: sum(transferFiles.size) })
      .from(transferFiles)
      .where(isNotNull(transferFiles.uploadId));
    if (Number(stored.total ?? 0) + bytes > bucketLimitBytes()) {
      throw new HttpError(413, "File storage is full. Delete some old files first.");
    }
    uploadId = await startUpload(id);
  } else await assertRelay(bytes);

  const chunkSize = direct ? BUCKET_PART_SIZE : CHUNK_SIZE;
  const [file] = await db
    .insert(transferFiles)
    .values({
      id,
      chatId: chat.id,
      sender: role,
      name: cleanFileName(name),
      type: cleanType(type),
      size: bytes,
      chunkSize,
      chunkCount: Math.max(1, Math.ceil(bytes / chunkSize)),
      uploadId,
      createdAt: Date.now(),
      expiresAt: chat.createdAt + RETENTION_MS,
    })
    .returning();
  return { id: file.id, chunkSize: file.chunkSize, chunkCount: file.chunkCount, links: await linksFor(file, []) };
}

export async function getFile(id) {
  const file = await db.query.transferFiles.findFirst({ where: eq(transferFiles.id, String(id)) });
  if (!file || ((await autoDeleteOn()) && file.expiresAt < Date.now())) throw new HttpError(404, "This file is no longer available.");
  return file;
}

function expectedLength(file, index) {
  return index === file.chunkCount - 1 ? file.size - index * file.chunkSize : file.chunkSize;
}

/** Where the browser sends the parts still missing, or undefined when they go through the app. */
function linksFor(file, received) {
  if (!file.uploadId) return undefined;
  const have = new Set(received);
  const missing = Array.from({ length: file.chunkCount }, (_, index) => index).filter((index) => !have.has(index));
  return partLinks(file.id, file.uploadId, missing);
}

/** The parts of an unfinished upload already held, so a retry sends only the rest, and where to send those. */
export async function resumeUpload(file) {
  if (file.status === "ready") return { received: [] };
  if (!file.uploadId) return { received: await receivedParts(file.id) };
  const parts = await uploadedParts(file.id, file.uploadId);
  if (!parts) {
    // Closed with every byte in place means only the last step was lost; otherwise it has to start over.
    if ((await storedSize(file.id)) !== file.size) throw new HttpError(404, "This upload has expired.");
    return { received: Array.from({ length: file.chunkCount }, (_, index) => index), links: {} };
  }
  const received = parts.filter((part) => part.size === expectedLength(file, part.index)).map((part) => part.index);
  return { received, links: await linksFor(file, received) };
}

async function finishStored(file) {
  const parts = await uploadedParts(file.id, file.uploadId);
  if (!parts) {
    if ((await storedSize(file.id)) === file.size) return;
    throw new HttpError(409, "Some parts are missing. Retrying.");
  }
  // The links do not limit how much is sent to them, so sizes are checked here.
  const good = parts.filter((part) => part.index < file.chunkCount && part.size === expectedLength(file, part.index));
  if (good.length !== file.chunkCount || parts.length !== good.length) {
    throw new HttpError(409, "Some parts are missing. Retrying.");
  }
  await finishUpload(file.id, file.uploadId, good);
}

async function receivedParts(fileId) {
  const rows = await db
    .select({ index: transferChunks.index })
    .from(transferChunks)
    .where(eq(transferChunks.fileId, fileId));
  return rows.map((row) => row.index);
}

export async function putChunk(file, index, data) {
  if (file.status !== "uploading") throw new HttpError(409, "This upload is already finished.");
  if (file.uploadId) throw new HttpError(409, "This file is sent to storage directly.");
  if (!Number.isInteger(index) || index < 0 || index >= file.chunkCount) throw new HttpError(400, "Invalid part.");
  if (data.byteLength !== expectedLength(file, index)) throw new HttpError(400, "That part arrived incomplete. Retrying.");

  await db
    .insert(transferChunks)
    .values({ fileId: file.id, index, data: seal(Buffer.from(data)) })
    .onConflictDoUpdate({ target: [transferChunks.fileId, transferChunks.index], set: { data: sql`excluded.data` } });
}

export async function completeFile(file) {
  if (file.status === "ready") throw new HttpError(409, "This upload is already finished.");
  if (file.uploadId) await finishStored(file);
  else {
    const received = (await receivedCounts([file.id])).get(file.id) ?? 0;
    if (received !== file.chunkCount) throw new HttpError(409, "Some parts are missing. Retrying.");
  }

  const updated = await db
    .update(transferFiles)
    .set({ status: "ready" })
    .where(and(eq(transferFiles.id, file.id), eq(transferFiles.status, "uploading")))
    .returning();
  if (!updated.length) throw new HttpError(409, "This upload is already finished.");

  const chat = await getChat(file.chatId);
  const message = await addMessage(chat, file.sender, { fileId: file.id });
  return { chat, message: messageView(message, new Map([[file.id, updated[0]]])) };
}

/**
 * Stores a file that arrives as a stream of unknown length, for uploads made
 * on the server (the agent API). Parts are cut to CHUNK_SIZE as bytes arrive.
 */
export async function ingestFile(chat, role, { name, type }, source) {
  assertOpen(chat, role);
  const refused = refusal({ name, type });
  if (refused) throw new HttpError(413, refused);
  const [file] = await db
    .insert(transferFiles)
    .values({
      id: randomId(16),
      chatId: chat.id,
      sender: role,
      name: cleanFileName(name),
      type: cleanType(type),
      size: 0,
      chunkSize: CHUNK_SIZE,
      chunkCount: 0,
      createdAt: Date.now(),
      expiresAt: chat.createdAt + RETENTION_MS,
    })
    .returning();

  let size = 0;
  let index = 0;
  let pending = [];
  let pendingBytes = 0;
  const flush = async (bytes) => {
    const data = Buffer.concat(pending, pendingBytes);
    const part = data.subarray(0, bytes);
    const rest = data.subarray(bytes);
    await db.insert(transferChunks).values({ fileId: file.id, index, data: seal(part) });
    index += 1;
    pending = rest.length ? [rest] : [];
    pendingBytes = rest.length;
  };

  try {
    for await (const piece of source) {
      const bytes = Buffer.from(piece);
      size += bytes.length;
      const tooBig = refusal({ size });
      if (tooBig) throw new HttpError(413, tooBig);
      pending.push(bytes);
      pendingBytes += bytes.length;
      while (pendingBytes >= CHUNK_SIZE) await flush(CHUNK_SIZE);
    }
    if (pendingBytes > 0 || index === 0) await flush(pendingBytes);
    await db.update(transferFiles).set({ size, chunkCount: index }).where(eq(transferFiles.id, file.id));
    return await completeFile({ ...file, size, chunkCount: index });
  } catch (error) {
    await deleteFileRows([file.id]);
    throw error;
  }
}

export async function deleteFile(file) {
  await deleteFileRows([file.id]);
}

/** Parts fetched ahead of the one being sent, so a download does not wait on the database between parts. */
const READ_AHEAD = 4;

/** A stream that only asks the bucket for the file once someone reads it. */
function storedStream(file) {
  let reader;
  return new ReadableStream({
    async pull(controller) {
      reader ??= (await readStored(file.id)).getReader();
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader?.cancel(reason);
    },
  });
}

/** Streams the decrypted file part by part, so large files never sit in memory. */
export function fileStream(file) {
  if (file.uploadId) return storedStream(file);
  let index = 0;
  const ahead = [];
  const fetchPart = async (part) => {
    const row = await db.query.transferChunks.findFirst({
      where: and(eq(transferChunks.fileId, file.id), eq(transferChunks.index, part)),
    });
    if (!row) throw new Error("Missing part");
    return new Uint8Array(unseal(row.data));
  };
  return new ReadableStream({
    async pull(controller) {
      while (ahead.length < READ_AHEAD && index < file.chunkCount) {
        const part = fetchPart(index++);
        // A failure surfaces when its turn comes; until then it must not count as unhandled.
        part.catch(() => {});
        ahead.push(part);
      }
      if (!ahead.length) return controller.close();
      controller.enqueue(await ahead.shift());
    },
    cancel() {
      ahead.length = 0;
      index = file.chunkCount;
    },
  });
}

/* Admin overview */

export async function listChats() {
  const unread = db
    .select({ chatId: transferMessages.chatId, total: count().as("total") })
    .from(transferMessages)
    .innerJoin(transferChats, eq(transferChats.id, transferMessages.chatId))
    .where(and(eq(transferMessages.sender, "guest"), gt(transferMessages.id, transferChats.adminReadId)))
    .groupBy(transferMessages.chatId)
    .as("unread");

  const chats = await db
    .select({ chat: transferChats, unread: unread.total })
    .from(transferChats)
    .leftJoin(unread, eq(unread.chatId, transferChats.id))
    .where(live)
    .orderBy(desc(transferChats.activeAt));

  const ids = chats.map((row) => row.chat.id);
  const last = ids.length
    ? await db
        .select()
        .from(transferMessages)
        .where(
          inArray(
            transferMessages.id,
            db.select({ id: sql`max(${transferMessages.id})` }).from(transferMessages).groupBy(transferMessages.chatId),
          ),
        )
    : [];
  const lastFiles = last.filter((message) => message.fileId).map((message) => message.fileId);
  const files = lastFiles.length ? await db.select().from(transferFiles).where(inArray(transferFiles.id, lastFiles)) : [];
  const filesById = new Map(files.map((file) => [file.id, file]));
  const lastByChat = new Map(last.map((message) => [message.chatId, messageView(message, filesById)]));

  const now = Date.now();
  const on = await autoDeleteOn();
  return chats.map(({ chat, unread: total }) => ({
    ...chatView(chat, "admin", on),
    activeAt: chat.activeAt,
    unread: total ?? 0,
    online: now - (chat.guestSeenAt ?? 0) < ONLINE_MS,
    typing: now - (chat.guestTypingAt ?? 0) < TYPING_MS,
    last: lastByChat.get(chat.id) ?? null,
  }));
}

/** Finished files for a zip, oldest first: one chat, or every chat when chatId is null. */
export async function readyFiles(chatId) {
  const now = Date.now();
  const where = [eq(transferFiles.status, "ready"), live];
  if (await autoDeleteOn()) where.push(gt(transferFiles.expiresAt, now));
  if (chatId) where.push(eq(transferFiles.chatId, chatId));
  const rows = await db
    .select({ file: transferFiles, chatName: transferChats.name })
    .from(transferFiles)
    .innerJoin(transferChats, eq(transferChats.id, transferFiles.chatId))
    .where(and(...where))
    .orderBy(transferFiles.createdAt);
  return rows.map(({ file, chatName }) => ({ ...file, chatName }));
}

export async function listFiles() {
  const on = await autoDeleteOn();
  const rows = await db
    .select({ file: transferFiles, chatName: transferChats.name })
    .from(transferFiles)
    .innerJoin(transferChats, eq(transferChats.id, transferFiles.chatId))
    .where(and(eq(transferFiles.status, "ready"), live))
    .orderBy(desc(transferFiles.createdAt));
  return rows.map(({ file, chatName }) => ({
    ...fileView(file),
    chatId: file.chatId,
    chatName,
    createdAt: file.createdAt,
    expiresAt: on ? file.expiresAt : null,
  }));
}

/** Chats in Recently deleted, most recently deleted first, with when each one goes for good. */
export async function listDeletedChats() {
  const chats = await db
    .select()
    .from(transferChats)
    .where(isNotNull(transferChats.deletedAt))
    .orderBy(desc(transferChats.deletedAt));
  if (!chats.length) return [];

  const ids = chats.map((chat) => chat.id);
  const [messages, files] = await Promise.all([
    db
      .select({ chatId: transferMessages.chatId, total: count() })
      .from(transferMessages)
      .where(inArray(transferMessages.chatId, ids))
      .groupBy(transferMessages.chatId),
    db
      .select({ chatId: transferFiles.chatId, total: count(), bytes: sum(transferFiles.size) })
      .from(transferFiles)
      .where(and(inArray(transferFiles.chatId, ids), eq(transferFiles.status, "ready")))
      .groupBy(transferFiles.chatId),
  ]);
  const messagesBy = new Map(messages.map((row) => [row.chatId, row.total]));
  const filesBy = new Map(files.map((row) => [row.chatId, row]));

  const on = await autoDeleteOn();
  return chats.map((chat) => {
    const expires = expiresOf(chat, on);
    const purge = chat.deletedAt + TRASH_MS;
    return {
      ...chatView(chat, "admin", on),
      deletedAt: chat.deletedAt,
      purgeAt: expires ? Math.min(expires, purge) : purge,
      messages: messagesBy.get(chat.id) ?? 0,
      files: filesBy.get(chat.id)?.total ?? 0,
      bytes: Number(filesBy.get(chat.id)?.bytes ?? 0),
    };
  });
}
