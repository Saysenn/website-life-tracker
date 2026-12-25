"use client";

/*
 * Keeps files that are still sending in IndexedDB, so a reload, a lost connection or a closed tab does
 * not lose them: the chat picks them up again where the server left off. Best effort throughout: when
 * the browser refuses (private mode, no space), sending simply carries on without the safety net.
 */

const DB_NAME = "transfer-uploads";
const STORES = ["jobs", "blobs"];
/** Unsent files older than this are dropped rather than resumed. */
const KEEP_MS = 3 * 24 * 60 * 60 * 1000;

let opening = null;

function open() {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("No IndexedDB"));
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("jobs")) db.createObjectStore("jobs", { keyPath: "key" }).createIndex("scope", "scope");
      if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB blocked"));
  }).catch((error) => {
    opening = null;
    throw error;
  });
  return opening;
}

const settle = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** Every transaction spans both stores, so they run strictly in the order they were made. */
async function transact(mode, work) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES, mode);
    let result;
    Promise.resolve(work(tx.objectStore("jobs"), tx.objectStore("blobs"))).then(
      (value) => (result = value),
      (error) => {
        try {
          tx.abort();
        } catch {}
        reject(error);
      },
    );
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
  });
}

const quiet = (promise) => promise.catch(() => null);

/** Saves a job's details, and its file when given. */
export function saveJob(meta, file) {
  return quiet(
    transact("readwrite", (jobs, blobs) => {
      jobs.put(meta);
      if (file) blobs.put(file, meta.key);
    }),
  );
}

export function removeJob(key) {
  return quiet(
    transact("readwrite", (jobs, blobs) => {
      jobs.delete(key);
      blobs.delete(key);
    }),
  );
}

/** Unsent files for one chat, oldest first, each with its File back. */
export async function loadJobs(scope) {
  const loaded = await quiet(
    transact("readwrite", async (jobs, blobs) => {
      const metas = await settle(jobs.index("scope").getAll(scope));
      const out = [];
      for (const meta of metas) {
        const blob = await settle(blobs.get(meta.key));
        if (!blob || Date.now() - meta.addedAt > KEEP_MS) {
          jobs.delete(meta.key);
          blobs.delete(meta.key);
          continue;
        }
        const file =
          blob instanceof File && blob.name === meta.name
            ? blob
            : new File([blob], meta.name, { type: meta.type, lastModified: meta.lastModified ?? Date.now() });
        out.push({ ...meta, file });
      }
      return out;
    }),
  );
  return (loaded ?? []).sort((a, b) => a.addedAt - b.addedAt);
}

/*
 * One tab per job: a job restored in two open tabs would be sent twice. Locks are held for the life of
 * the page (the browser drops them when it closes), or until the job finishes or is cancelled.
 */
const held = new Map();

export async function claim(key) {
  if (held.has(key)) return true;
  if (typeof navigator === "undefined" || !navigator.locks) {
    held.set(key, () => {});
    return true;
  }
  return new Promise((resolve) => {
    navigator.locks
      .request(`transfer-upload:${key}`, { ifAvailable: true }, (lock) => {
        if (!lock) return resolve(false);
        return new Promise((release) => {
          held.set(key, release);
          resolve(true);
        });
      })
      .catch(() => resolve(true));
  });
}

export function unclaim(key) {
  held.get(key)?.();
  held.delete(key);
}

/*
 * What this browser already sent to a chat: file fingerprint → the name it went out under.
 * Lets picking the same files again skip the ones that are already there.
 */
const SENT_PREFIX = "ft-sent:";
const SENT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const SENT_MAX = 2000;

export const fingerprint = (file) => `${file.name}|${file.size}|${file.lastModified}`;

function readSent(scope) {
  try {
    return JSON.parse(localStorage.getItem(SENT_PREFIX + scope))?.files ?? {};
  } catch {
    return {};
  }
}

function writeSent(scope, files) {
  try {
    const entries = Object.entries(files).slice(-SENT_MAX);
    localStorage.setItem(SENT_PREFIX + scope, JSON.stringify({ at: Date.now(), files: Object.fromEntries(entries) }));
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(SENT_PREFIX) || key === SENT_PREFIX + scope) continue;
      const at = JSON.parse(localStorage.getItem(key))?.at ?? 0;
      if (Date.now() - at > SENT_KEEP_MS) localStorage.removeItem(key);
    }
  } catch {}
}

/** The name a file with this fingerprint was sent under in this chat, if it was. */
export function sentAs(scope, print) {
  return scope ? readSent(scope)[print] : undefined;
}

export function rememberSent(scope, entries) {
  if (!scope || !entries.length) return;
  const files = readSent(scope);
  entries.forEach(([print, name]) => {
    delete files[print];
    files[print] = name;
  });
  writeSent(scope, files);
}

export function forgetSent(scope, print) {
  if (!scope) return;
  const files = readSent(scope);
  if (!(print in files)) return;
  delete files[print];
  writeSent(scope, files);
}
