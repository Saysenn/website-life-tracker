"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { scrubFile } from "@/lib/tools/scrub";
import { call, limiter, retryable, uploadFile } from "./api";
import {
  claim,
  fingerprint,
  forgetSent,
  loadJobs,
  rememberSent,
  removeJob,
  saveJob,
  sentAs,
  unclaim,
} from "./upload-store";

const ACTIVE_FILES = 5;
/** Cleaning anything but a video holds the whole file in memory: two at a time keeps phones from running out. */
const cleaning = limiter(2);
const PROGRESS_MS = 200;
/** Speed and time left come from this much recent history. */
const SPEED_WINDOW_MS = 5000;

const newKey = () =>
  globalThis.crypto?.randomUUID?.() ?? `u${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

/** "photo.jpg" → "photo (2).jpg", the first one not in `taken` (lower-case names). */
function freeName(name, taken) {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n += 1) {
    const candidate = `${base} (${n})${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

const itemOf = (job, status = "queued") => ({
  key: job.key,
  file: job.file,
  name: job.name,
  size: job.file.size,
  type: job.file.type,
  loaded: 0,
  speed: 0,
  eta: Infinity,
  status,
  error: null,
});

/**
 * Upload queue. Five files go at once; each tracks bytes sent, speed and time left.
 * Every file is kept in IndexedDB until it has gone, so a reload or a dropped connection
 * resumes it (only the parts the server is missing). `scope` names the chat, once known.
 * Finished uploads call onSent with the chat message the server created (null when the
 * message comes through the next sync instead).
 */
export function useUploads({ scope, onSent, onError, onRestored }) {
  const [items, setItems] = useState([]);
  const queue = useRef([]);
  const jobs = useRef(new Map());
  const active = useRef(0);
  const callbacks = useRef({ onSent, onError, onRestored });
  const scopeRef = useRef(scope);
  const meters = useRef(new Map());
  const ticker = useRef(null);

  useEffect(() => {
    callbacks.current = { onSent, onError, onRestored };
  });

  const patch = useCallback((key, values) => {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...values } : item)));
  }, []);

  /*
   * Progress lands many times a second per part, and not at all when the connection stalls. So it is only
   * noted here, and one steady tick renders every file: speed is what moved in the last few seconds.
   */
  const reportProgress = useCallback((key, loaded) => {
    const meter = meters.current.get(key);
    if (meter) meter.loaded = loaded;
    else meters.current.set(key, { loaded, samples: [{ at: performance.now(), loaded }] });
    if (ticker.current) return;
    ticker.current = setInterval(() => {
      if (!meters.current.size) {
        clearInterval(ticker.current);
        ticker.current = null;
        return;
      }
      const now = performance.now();
      const updates = new Map();
      meters.current.forEach((each, id) => {
        const { samples } = each;
        samples.push({ at: now, loaded: each.loaded });
        while (samples.length > 2 && now - samples[1].at >= SPEED_WINDOW_MS) samples.shift();
        const seconds = (now - samples[0].at) / 1000;
        const speed = seconds >= 0.8 ? Math.max(0, each.loaded - samples[0].loaded) / seconds : 0;
        updates.set(id, { loaded: each.loaded, speed });
      });
      setItems((current) =>
        current.map((item) => {
          const update = item.status === "uploading" && updates.get(item.key);
          if (!update) return item;
          return { ...item, ...update, eta: update.speed ? (item.size - update.loaded) / update.speed : Infinity };
        }),
      );
    }, PROGRESS_MS);
  }, []);

  const meta = (job) => ({
    key: job.key,
    scope: job.scope,
    createUrl: job.createUrl,
    name: job.name,
    type: job.file.type,
    size: job.file.size,
    lastModified: job.file.lastModified,
    print: job.print,
    // A video is saved as picked and cleaned again on resume: instant, and it saves writing it to disk twice.
    cleaned: job.cleaned && !job.quick,
    upload: job.upload,
    addedAt: job.addedAt,
  });

  /** Writes the job down (its file too, when that changed since the last write). */
  const persist = useCallback((job) => {
    if (job.dropped) return;
    if (!job.scope) {
      if (!scopeRef.current) return;
      job.scope = scopeRef.current;
      rememberSent(job.scope, [[job.print, job.name]]);
    }
    const file = job.savedFile === job.file ? undefined : job.file;
    job.savedFile = job.file;
    saveJob(meta(job), file);
  }, []);

  const drop = useCallback((job) => {
    job.dropped = true;
    jobs.current.delete(job.key);
    queue.current = queue.current.filter((each) => each !== job);
    meters.current.delete(job.key);
    unclaim(job.key);
    removeJob(job.key);
    setItems((current) => current.filter((item) => item.key !== job.key));
  }, []);

  const pump = useCallback(
    function run() {
      while (active.current < ACTIVE_FILES && queue.current.length) {
        const job = queue.current.shift();
        if (job.dropped) continue;
        const controller = new AbortController();
        const { signal } = controller;
        job.controller = controller;
        active.current += 1;
        patch(job.key, { status: job.cleaned ? "uploading" : "cleaning", error: null });

        (async () => {
          if (!job.cleaned) {
            const cleaned = await scrubFile(job.file, (task) =>
              cleaning(() => (signal.aborted ? { file: job.file, quick: false } : task())),
            );
            if (signal.aborted) throw Object.assign(new Error("Cancelled"), { aborted: true });
            job.quick = cleaned.quick;
            if (cleaned.quick && job.savedFile) job.savedFile = cleaned.file;
            job.file = cleaned.file;
            job.cleaned = true;
            persist(job);
          }
          const file = job.file;
          patch(job.key, { status: "uploading", size: file.size, loaded: 0, speed: 0, eta: Infinity });
          return uploadFile({
            file,
            createUrl: job.createUrl,
            upload: job.upload,
            signal,
            onCreated: (upload) => {
              job.upload = upload;
              persist(job);
            },
            onProgress: (loaded) => reportProgress(job.key, loaded),
          });
        })()
          .then((message) => {
            if (job.dropped) return;
            if (job.stopped) {
              // Finished just as the chat closed: nothing left to resume.
              unclaim(job.key);
              removeJob(job.key);
              return;
            }
            drop(job);
            callbacks.current.onSent?.(message);
          })
          .catch((error) => {
            if (job.dropped || job.stopped || signal.aborted) return;
            const again = retryable(error);
            job.failed = again ? "retry" : "fatal";
            patch(job.key, { status: "error", error: error.message, retryable: again });
            if (!again) return callbacks.current.onError?.(error);
            // A server hiccup while online: try again on its own a few times. Offline waits for the "online" event.
            if (navigator.onLine && job.autoTries < 3) {
              const delay = 4000 * 2 ** job.autoTries;
              job.autoTries += 1;
              job.timer = setTimeout(() => {
                if (job.failed && !job.dropped && !job.stopped) {
                  enqueueRef.current(job);
                  run();
                }
              }, delay);
            }
          })
          .finally(() => {
            job.controller = null;
            meters.current.delete(job.key);
            active.current -= 1;
            run();
          });
      }
    },
    [drop, patch, persist, reportProgress],
  );

  const enqueue = useCallback(
    (job) => {
      if (job.controller || queue.current.includes(job)) return;
      clearTimeout(job.timer);
      job.failed = null;
      queue.current.push(job);
      patch(job.key, { status: "queued", loaded: 0, speed: 0, eta: Infinity, error: null, retryable: false });
    },
    [patch],
  );
  const enqueueRef = useRef(enqueue);
  useEffect(() => {
    enqueueRef.current = enqueue;
  });

  /**
   * Queues files to send. `existing` is the files already in the chat ({ name, size }).
   * A file already sent or sending is skipped; one whose name is taken by a different file
   * goes out as "name (2).ext". Returns { added, skipped, renamed } for the caller to report.
   */
  const add = useCallback(
    (fileList, createUrl, existing = []) => {
      const inChat = new Map();
      existing.forEach((file) => {
        const name = file.name?.toLowerCase();
        if (!name) return;
        if (!inChat.has(name)) inChat.set(name, new Set());
        inChat.get(name).add(file.size);
      });
      const pending = [...jobs.current.values()];
      const taken = new Set([...inChat.keys(), ...pending.map((job) => job.name.toLowerCase())]);
      const prints = new Set(pending.map((job) => job.print));

      const added = [];
      const skipped = [];
      const renamed = [];
      for (const original of Array.from(fileList)) {
        const print = fingerprint(original);
        const lower = original.name.toLowerCase();
        const sentName = sentAs(scopeRef.current, print);
        if (
          prints.has(print) ||
          (sentName && inChat.has(sentName.toLowerCase())) ||
          inChat.get(lower)?.has(original.size)
        ) {
          skipped.push(original.name);
          continue;
        }
        prints.add(print);
        let file = original;
        if (taken.has(lower)) {
          const name = freeName(original.name, taken);
          file = new File([original], name, { type: original.type, lastModified: original.lastModified });
          renamed.push([original.name, name]);
        }
        taken.add(file.name.toLowerCase());
        added.push({
          key: newKey(),
          file,
          name: file.name,
          print,
          createUrl,
          cleaned: false,
          upload: null,
          addedAt: Date.now(),
          autoTries: 0,
        });
      }

      if (added.length) {
        added.forEach((job) => {
          jobs.current.set(job.key, job);
          claim(job.key);
          persist(job);
        });
        setItems((current) => [...current, ...added.map((job) => itemOf(job))]);
        queue.current.push(...added);
        pump();
      }
      return { added: added.length, skipped, renamed };
    },
    [persist, pump],
  );

  const cancel = useCallback(
    (key) => {
      const job = jobs.current.get(key);
      if (!job) return;
      const upload = job.upload;
      clearTimeout(job.timer);
      drop(job);
      forgetSent(job.scope, job.print);
      job.controller?.abort();
      if (upload) call(`/api/transfer/files/${upload.id}`, { method: "DELETE" }).catch(() => {});
    },
    [drop],
  );

  const retry = useCallback(
    (key) => {
      const job = jobs.current.get(key);
      if (!job?.failed) return;
      job.autoTries = 0;
      enqueue(job);
      pump();
    },
    [enqueue, pump],
  );

  /** Sends every failed file again; `onlyRetryable` leaves out the ones the server refused outright. */
  const retryAll = useCallback(
    (onlyRetryable = false) => {
      jobs.current.forEach((job) => {
        if (!job.failed || (onlyRetryable && job.failed !== "retry")) return;
        if (!onlyRetryable) job.autoTries = 0;
        enqueue(job);
      });
      pump();
    },
    [enqueue, pump],
  );

  // Back online, or back on the tab after the phone slept it: pick up whatever failed on the connection.
  useEffect(() => {
    const resume = () => retryAll(true);
    const wake = () => document.visibilityState === "visible" && navigator.onLine && resume();
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [retryAll]);

  // Once the chat is known: write down files added before it was, and resume what an earlier visit left unsent.
  useEffect(() => {
    scopeRef.current = scope;
    if (!scope) return;
    jobs.current.forEach((job) => persist(job));
    let stale = false;
    (async () => {
      const stored = await loadJobs(scope);
      const restored = [];
      for (const record of stored) {
        if (stale) return;
        if (jobs.current.has(record.key) || !(await claim(record.key))) continue;
        const { file, ...rest } = record;
        restored.push({ ...rest, file, savedFile: file, autoTries: 0 });
      }
      if (stale || !restored.length) return;
      restored.forEach((job) => jobs.current.set(job.key, job));
      setItems((current) => [...current, ...restored.map((job) => itemOf(job))]);
      queue.current.push(...restored);
      pump();
      callbacks.current.onRestored?.(restored.length);
    })();
    return () => {
      stale = true;
    };
  }, [scope, persist, pump]);

  // Leaving the chat stops sending but keeps every file and its server parts for next time.
  useEffect(() => {
    const all = jobs.current;
    return () => {
      clearInterval(ticker.current);
      ticker.current = null;
      all.forEach((job) => {
        job.stopped = true;
        clearTimeout(job.timer);
        job.controller?.abort();
      });
    };
  }, []);

  useEffect(() => {
    const busy = items.some((item) => ["queued", "cleaning", "uploading"].includes(item.status));
    if (!busy) return;
    const warn = (event) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [items]);

  return { items, add, cancel, retry, retryAll };
}
