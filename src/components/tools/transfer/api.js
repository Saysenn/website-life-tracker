const cancelled = () => Object.assign(new Error("Cancelled"), { aborted: true });

export async function call(url, { method = "POST", body, signal } = {}) {
  if (signal?.aborted) throw cancelled();
  let response;
  try {
    response = await fetch(url, {
      method,
      cache: "no-store",
      signal,
      headers: { "x-transfer": "1", ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    throw Object.assign(new Error(offline() ? OFFLINE : "Connection lost."), { status: 0, cause: error });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || "Something went wrong. Try again."), { status: response.status });
  return data;
}

export const OFFLINE = "No connection. Sending picks up again when you are back online.";
const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** Worth trying again: the connection dropped, the server hiccuped, or it asked us to slow down. */
export const retryable = (error) =>
  !error?.aborted && (!error?.status || error.status === 408 || error.status === 429 || error.status >= 500);

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const done = () => {
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    const stop = () => {
      clearTimeout(timer);
      reject(cancelled());
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Runs at most `size` tasks at once; the rest wait their turn, first come first served. */
export function limiter(size) {
  let running = 0;
  const waiting = [];
  const next = () => {
    if (running >= size || !waiting.length) return;
    running += 1;
    waiting.shift()();
  };
  return async (task) => {
    await new Promise((resolve) => {
      waiting.push(resolve);
      next();
    });
    try {
      return await task();
    } finally {
      running -= 1;
      next();
    }
  };
}

/*
 * Parts in flight across every file being sent, so one big file gets the whole pipe and five files share it.
 * Plain http (local dev) is HTTP/1.1 with six connections per host: leave room there for the chat's polling.
 */
const PARALLEL_PARTS = typeof location !== "undefined" && location.protocol === "https:" ? 8 : 4;
const parts = limiter(PARALLEL_PARTS);
/** A part refused for these reasons will be refused again; anything else (a torn body, a 5xx) is worth another go. */
const PART_FATAL = [401, 403, 404, 409, 413];

/** Retries a small request through blips; gives up straight away when the device is offline. */
async function retrying(task, signal, tries = 5) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      if (!retryable(error) || attempt >= tries || offline()) throw error;
      await wait(Math.min(8_000, 400 * 2 ** attempt), signal);
    }
  }
}

function putPart(url, blob, onProgress, signal) {
  return new Promise((resolve, reject) => {
    // Cancelled while the part was waiting for a slot: the abort event has already fired, so it would never
    // reach this request.
    if (signal?.aborted) return reject(cancelled());
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open("PUT", url);
    xhr.setRequestHeader("x-transfer", "1");
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () => {
      signal?.removeEventListener("abort", abort);
      if (xhr.status < 300) return resolve();
      let message = "Upload failed.";
      try {
        message = JSON.parse(xhr.responseText).error || message;
      } catch {}
      reject(Object.assign(new Error(message), { status: xhr.status }));
    };
    xhr.onerror = () => {
      signal?.removeEventListener("abort", abort);
      reject(Object.assign(new Error(offline() ? OFFLINE : "Connection lost."), { status: 0 }));
    };
    xhr.onabort = () => reject(cancelled());
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(blob);
  });
}

/**
 * Where an earlier attempt at this upload got to: the parts the server already holds,
 * "done" when it finished after all, or null when it has to start over.
 */
async function resumeFrom(upload, file, signal) {
  let state;
  try {
    state = await retrying(() => call(`/api/transfer/files/${upload.id}?parts=1`, { method: "GET", signal }), signal);
  } catch (error) {
    if (error.status === 403 || error.status === 404) return null;
    throw error;
  }
  if (state.status === "ready") return "done";
  if (state.size !== file.size) {
    call(`/api/transfer/files/${upload.id}`, { method: "DELETE" }).catch(() => {});
    return null;
  }
  return { id: upload.id, chunkSize: state.chunkSize, chunkCount: state.chunkCount, received: new Set(state.received) };
}

/**
 * Sends a file in 3 MB parts through the shared pool, retrying each part with backoff.
 * `upload` is an earlier attempt ({ id, chunkSize, chunkCount }): only the parts the server is missing go again.
 * `onCreated` gets a fresh upload's details so the caller can resume it later. Calls onProgress with the
 * total bytes the server has so far. Resolves with the chat message, or null when the upload had already
 * finished (its message reaches the chat through the next sync).
 */
export async function uploadFile({ file, createUrl, upload, onCreated, onProgress, signal }) {
  let target = upload ? await resumeFrom(upload, file, signal) : null;
  if (target === "done") return null;
  if (!target) {
    const created = await retrying(
      () => call(createUrl, { body: { name: file.name, size: file.size, type: file.type }, signal }),
      signal,
    );
    target = { ...created, received: new Set() };
    onCreated?.({ id: created.id, chunkSize: created.chunkSize, chunkCount: created.chunkCount });
  }

  const { id, chunkSize, chunkCount } = target;
  let received = target.received;
  const sizeOf = (index) => Math.min(chunkSize, file.size - index * chunkSize);
  const sent = Array.from({ length: chunkCount }, (_, index) => (received.has(index) ? sizeOf(index) : 0));
  const report = () => onProgress(sent.reduce((total, value) => total + value, 0));
  report();

  // One failed part stops this file's other parts instead of letting them run on for nothing.
  const local = new AbortController();
  const stop = () => local.abort();
  signal?.addEventListener("abort", stop, { once: true });

  const sendPart = async (index) => {
    const part = file.slice(index * chunkSize, index * chunkSize + sizeOf(index));
    for (let attempt = 0; ; attempt += 1) {
      try {
        await putPart(
          `/api/transfer/files/${id}/${index}`,
          part,
          (loaded) => {
            sent[index] = loaded;
            report();
          },
          local.signal,
        );
        sent[index] = part.size;
        report();
        return;
      } catch (error) {
        sent[index] = 0;
        report();
        if (error.aborted || PART_FATAL.includes(error.status) || attempt >= 6 || offline()) throw error;
        await wait(Math.min(10_000, 500 * 2 ** attempt), local.signal);
      }
    }
  };

  const sendMissing = async () => {
    const missing = Array.from({ length: chunkCount }, (_, index) => index).filter((index) => !received.has(index));
    let next = 0;
    const worker = async () => {
      while (next < missing.length) {
        const index = missing[next++];
        await parts(() => sendPart(index));
        received.add(index);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_PARTS, missing.length) }, worker));
  };

  try {
    for (let round = 0; ; round += 1) {
      try {
        await sendMissing();
      } catch (error) {
        local.abort();
        throw signal?.aborted ? cancelled() : error;
      }
      try {
        return await retrying(() => call(`/api/transfer/files/${id}`, { signal }), signal);
      } catch (error) {
        // 409: parts went missing, or an earlier finish went through and only its answer was lost.
        if (error.status !== 409 || round >= 2) throw error;
        const state = await resumeFrom({ id }, file, signal);
        if (state === "done") return null;
        if (!state) throw error;
        received = state.received;
        sent.forEach((_, index) => (sent[index] = received.has(index) ? sizeOf(index) : 0));
        report();
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
