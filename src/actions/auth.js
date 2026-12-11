"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth, signIn, signOut } from "@/auth";
import {
  FILES_HOME,
  FILES_ROLE,
  clearFailures,
  clientIp,
  isBlocked,
  recordFailure,
  verifyLogin,
  verifyPassword,
} from "@/lib/login";
import { clearGuestCookie, setGuestCookie, visitorInfo } from "@/lib/transfer/access";
import { openSelfChat, purgeExpired } from "@/lib/transfer/store";

const SELF_PAGE = "/me";
/** A sign in on someone else's phone should not last forever. */
const SELF_DAYS = 30;

/** Same-site paths only. Browsers drop tabs and newlines and treat a backslash as "/", so "/<tab>/evil.com" would leave the site. */
function safeRedirect(value) {
  const path = typeof value === "string" ? value : "";
  return /^\/(?![/\\])[^\\\x00-\x1f\x7f]*$/.test(path) ? path : "/";
}

/** Checks the form against the accounts in `allowed`. Returns { role } or { error }. */
async function check(formData, allowed) {
  const username = String(formData.get("username") ?? "");
  const password = String(formData.get("password") ?? "");
  const code = String(formData.get("code") ?? "");
  const ip = clientIp(await headers());

  if (await isBlocked(ip)) return { error: "Too many attempts. Try again in 15 minutes.", username };
  const role = verifyLogin(username, password, code);
  if (!role || !allowed.includes(role)) {
    await recordFailure(ip);
    return { error: "Username or password is incorrect.", username };
  }

  await clearFailures(ip);
  return { role, username, password, code };
}

async function attempt(formData, allowed) {
  const result = await check(formData, allowed);
  if (result.error) return result;
  const { role, username, password, code } = result;
  const redirectTo = role === FILES_ROLE ? FILES_HOME : safeRedirect(formData.get("next"));
  await signIn("credentials", { username, password, code, redirectTo });
}

export async function login(_state, formData) {
  return attempt(formData, ["admin", FILES_ROLE]);
}

/** The public /files login only lets the file transfer account in, never the admin. */
export async function loginFiles(_state, formData) {
  return attempt(formData, [FILES_ROLE]);
}

export async function logout() {
  const role = (await auth())?.user?.role;
  await signOut({ redirectTo: role === FILES_ROLE ? "/files" : "/login" });
}

/**
 * /me: the password alone opens your own chat on this device. It never starts an app
 * session, so a borrowed phone can send to the admin and read the replies, nothing else.
 * Returns { ok } or { error }; the page then sends what was written and attached.
 */
export async function unlockSelf(formData) {
  const password = String(formData.get("password") ?? "");
  const code = String(formData.get("code") ?? "");
  const requestHeaders = await headers();
  const ip = clientIp(requestHeaders);
  if (await isBlocked(ip)) return { error: "Too many attempts. Try again in 15 minutes." };
  if (!verifyPassword(password, code)) {
    await recordFailure(ip);
    return { error: "That password is not right." };
  }
  await clearFailures(ip);
  await purgeExpired();
  const { chat, token } = await openSelfChat(visitorInfo({ headers: requestHeaders }));
  await setGuestCookie(chat, token, { maxDays: SELF_DAYS });
  return { ok: true };
}

export async function logoutSelf() {
  await clearGuestCookie();
  redirect(SELF_PAGE);
}
