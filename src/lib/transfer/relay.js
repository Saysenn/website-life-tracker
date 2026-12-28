import "server-only";
import { gt, lt, sql, sum } from "drizzle-orm";
import { db } from "@/db";
import { transferRelay } from "@/db/schema";
import { HttpError } from "./access";

/*
 * Counts file bytes that pass through the app itself. Vercel's free plan pauses the whole site past 10 GB
 * in 30 days, so file transfer stops short of that and everything else stays up.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 31;
const DEFAULT_GB = 7;

/** Off outside Vercel, unless a limit is set. */
function limitBytes() {
  const set = Number(process.env.TRANSFER_RELAY_GB);
  if (set > 0) return set * 1024 ** 3;
  return process.env.VERCEL ? DEFAULT_GB * 1024 ** 3 : Infinity;
}

const today = () => Math.floor(Date.now() / DAY_MS);

/** Throws when `bytes` more would go over the limit. */
export async function assertRelay(bytes) {
  const limit = limitBytes();
  if (limit === Infinity) return;
  const [row] = await db
    .select({ total: sum(transferRelay.bytes) })
    .from(transferRelay)
    .where(gt(transferRelay.day, today() - WINDOW_DAYS));
  if (Number(row.total ?? 0) + bytes > limit) {
    throw new HttpError(413, "File transfer has reached its monthly limit. Messages still work.");
  }
}

/** Checks the limit, then counts the bytes against it. */
export async function spendRelay(bytes) {
  if (limitBytes() === Infinity || !bytes) return;
  await assertRelay(bytes);
  await db
    .insert(transferRelay)
    .values({ day: today(), bytes })
    .onConflictDoUpdate({ target: transferRelay.day, set: { bytes: sql`${transferRelay.bytes} + excluded.bytes` } });
}

export async function pruneRelay() {
  await db.delete(transferRelay).where(lt(transferRelay.day, today() - WINDOW_DAYS));
}
