"use client";

import { ArrowRight, Eraser, Eye, EyeOff, Lock, LogOut, MessageSquare, Send, ShieldCheck, Timer, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { logoutSelf, unlockSelf } from "@/actions/auth";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/field";
import { Tooltip } from "@/components/ui/tooltip";
import { HOST_NAME, MAX_FILE_BYTES, MAX_MESSAGE, MAX_NAME, RETENTION_DAYS } from "@/lib/transfer/constants";
import { formatBytes } from "@/lib/tools/files";
import { cn, plural } from "@/lib/utils";
import { DropZone } from "../drop-zone";
import { chime } from "./alerts";
import { call } from "./api";
import { countdown, timeAgo, useNow } from "./format";
import { DownloadAll, readyCount } from "./download-all";
import { FileGlyph, Thread } from "./thread";

function Promises({ className, autoDelete = true }) {
  return (
    <div className={cn("flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-ink-3", className)}>
      <span className="inline-flex items-center gap-1.5">
        <ShieldCheck className="size-[1.3rem] text-success" />
        Encrypted in storage
      </span>
      <span className="inline-flex items-center gap-1.5">
        <Eraser className="size-[1.3rem]" />
        Location and other metadata removed
      </span>
      {autoDelete && (
        <span className="inline-flex items-center gap-1.5">
          <Timer className="size-[1.3rem]" />
          Deleted after {RETENTION_DAYS} days
        </span>
      )}
      <span className="inline-flex items-center gap-1.5">
        <Lock className="size-[1.3rem]" />
        Private to this chat
      </span>
    </div>
  );
}

/** Files picked before the chat opens. Anything over the size limit is left out with a note. */
function usePickedFiles() {
  const [files, setFiles] = useState([]);
  const add = (list) => {
    const picked = Array.from(list);
    const tooBig = picked.filter((file) => file.size > MAX_FILE_BYTES);
    if (tooBig.length) toast.error(`${plural(tooBig.length, "file")} over 2 GB left out`);
    setFiles((current) => [...current, ...picked.filter((file) => file.size <= MAX_FILE_BYTES)]);
  };
  const remove = (index) => setFiles((current) => current.filter((_, position) => position !== index));
  return { files, add, remove, total: files.reduce((sum, file) => sum + file.size, 0) };
}

function PickedFiles({ files, onRemove }) {
  if (!files.length) return null;
  return (
    <ul className="mt-2.5 grid max-h-[26rem] gap-1.5 overflow-y-auto">
      {files.map((file, index) => (
        <li key={`${file.name}-${index}`} className="flex animate-rise items-center gap-2.5 rounded-xl bg-sunken p-2">
          <FileGlyph file={file} className="size-8 bg-surface" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{file.name}</p>
            <p className="text-xs text-ink-3 tabular-nums">{formatBytes(file.size)}</p>
          </div>
          <button
            type="button"
            aria-label={`Remove ${file.name}`}
            onClick={() => onRemove(index)}
            className="flex size-7 items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            <X className="size-[1.4rem]" />
          </button>
        </li>
      ))}
    </ul>
  );
}

function Start({ linkKey, autoDelete, onStarted }) {
  const [name, setName] = useState("");
  const { files, add: addFiles, remove: removeFile, total } = usePickedFiles();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event) => {
    event.preventDefault();
    if (!name.trim()) return setError("Tell us your name first.");
    setPending(true);
    setError("");
    try {
      await call("/api/transfer/guest/start", { body: { key: linkKey, name } });
      onStarted(files);
    } catch (failure) {
      setError(failure.message);
      setPending(false);
    }
  };

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-[52rem] animate-rise">
        <div className="text-center">
          <span className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-ink text-ground shadow-card">
            <ArrowRight className="size-[2rem] -rotate-45" strokeWidth={2} />
          </span>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight">Send files securely</h1>
          <p className="mx-auto mt-1 max-w-[38rem] text-sm text-ink-3">
            Any file type, up to 2 GB each. You can chat while they upload and receive files back.
          </p>
        </div>

        <form onSubmit={submit} className="mt-7 rounded-2xl bg-surface p-4 shadow-card sm:p-5">
          <label htmlFor="guest-name" className="text-xs font-medium text-ink-2">
            Your name
          </label>
          <Input
            id="guest-name"
            value={name}
            maxLength={MAX_NAME}
            autoComplete="name"
            autoFocus
            placeholder="So they know who is sending"
            aria-invalid={Boolean(error) || undefined}
            onChange={(event) => setName(event.target.value)}
            className="mt-1.5"
          />

          <DropZone
            onFiles={addFiles}
            title="Choose files"
            hint="or drop them here"
            note="Optional. You can also add files once the chat opens."
            compact={files.length > 0}
            className={files.length ? "mt-4" : "mt-4 py-8 sm:py-10"}
          />

          <PickedFiles files={files} onRemove={removeFile} />

          {error && <p className="mt-3 text-xs text-danger">{error}</p>}

          <Button type="submit" pending={pending} className="mt-4 h-10 w-full rounded-xl text-base">
            {files.length ? `Send ${plural(files.length, "file")} · ${formatBytes(total)}` : "Start chat"}
            {!pending && <ArrowRight />}
          </Button>
        </form>

        <Promises className="mt-5" autoDelete={autoDelete} />
      </div>
    </main>
  );
}

/** The password is only asked for here, at the moment of sending. */
function PasswordDialog({ open, onOpenChange, twoFactor, sendLabel, onUnlocked }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event) => {
    event.preventDefault();
    if (!password || pending) return;
    setPending(true);
    setError("");
    try {
      const form = new FormData();
      form.set("password", password);
      form.set("code", code);
      const result = await unlockSelf(form);
      if (result?.error) {
        setError(result.error);
        setPassword("");
        return;
      }
      await onUnlocked();
    } catch (failure) {
      setError(failure.message || "Could not send. Try again.");
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !pending && onOpenChange(next)}
      title="Enter your password"
      description="The Life Tracker password, to confirm it is you. This device stays signed in to the chat for 30 days."
      className="max-w-[38rem]"
    >
      <form onSubmit={submit} className="grid gap-4">
        <Field label="Password" htmlFor="self-password">
          <div className="relative">
            <Input
              id="self-password"
              type={visible ? "text" : "password"}
              autoComplete="current-password"
              autoFocus
              value={password}
              aria-invalid={Boolean(error) || undefined}
              onChange={(event) => setPassword(event.target.value)}
              className="h-10 pr-10"
            />
            <button
              type="button"
              onClick={() => setVisible((value) => !value)}
              aria-label={visible ? "Hide password" : "Show password"}
              className="absolute top-1/2 right-1.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              {visible ? <EyeOff className="size-[1.4rem]" /> : <Eye className="size-[1.4rem]" />}
            </button>
          </div>
        </Field>
        {twoFactor && (
          <Field label="Authenticator code" htmlFor="self-code">
            <Input
              id="self-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={7}
              placeholder="6 digit code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              className="h-10"
            />
          </Field>
        )}
        {error && (
          <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger animate-pop">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="soft" onClick={() => onOpenChange(false)} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" pending={pending} disabled={!password}>
            {!pending && <Send />}
            {sendLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** /me before signing in: attach and write first, the password comes when you send. */
function Compose({ autoDelete, twoFactor, onStarted }) {
  const [text, setText] = useState("");
  const { files, add: addFiles, remove: removeFile, total } = usePickedFiles();
  // What the password dialog is confirming: "send", "open" (just read the chat), or null while closed.
  const [asking, setAsking] = useState(null);

  const body = text.trim();
  const ready = Boolean(body) || files.length > 0;
  const label = files.length
    ? `Send ${body ? "message and " : ""}${plural(files.length, "file")} · ${formatBytes(total)}`
    : "Send message";

  const afterUnlock = async () => {
    if (asking === "send" && body) await call("/api/transfer/guest/messages", { body: { body } });
    onStarted(asking === "send" ? files : []);
  };

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-[52rem] animate-rise">
        <div className="text-center">
          <span className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-ink text-ground shadow-card">
            <Send className="size-[1.9rem]" strokeWidth={2} />
          </span>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight">Send to {HOST_NAME.toLowerCase()}</h1>
          <p className="mx-auto mt-1 max-w-[38rem] text-sm text-ink-3">
            Attach files, write a note, or both. You are only asked for your password when you send.
          </p>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) setAsking("send");
          }}
          className="mt-7 rounded-2xl bg-surface p-4 shadow-card sm:p-5"
        >
          <label htmlFor="self-message" className="text-xs font-medium text-ink-2">
            Message
          </label>
          <Textarea
            id="self-message"
            value={text}
            maxLength={MAX_MESSAGE}
            autoFocus
            placeholder="Write something, or paste a link or files"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && ready) {
                event.preventDefault();
                setAsking("send");
              }
            }}
            onPaste={(event) => {
              if (event.clipboardData.files.length) {
                event.preventDefault();
                addFiles(event.clipboardData.files);
              }
            }}
            className="mt-1.5 max-h-[40dvh]"
          />

          <DropZone
            onFiles={addFiles}
            title="Choose files"
            hint="or drop them here"
            note="Any file type, up to 2 GB each."
            compact={files.length > 0}
            className={files.length ? "mt-3" : "mt-3 py-7 sm:py-9"}
          />

          <PickedFiles files={files} onRemove={removeFile} />

          <Button type="submit" disabled={!ready} className="mt-4 h-10 w-full rounded-xl text-base">
            <span className="truncate">{ready ? label : "Send"}</span>
            <ArrowRight />
          </Button>
        </form>

        <p className="mt-3 text-center text-xs text-ink-3">
          Nothing to send?{" "}
          <button
            type="button"
            onClick={() => setAsking("open")}
            className="font-medium text-ink-2 underline decoration-ink-4 underline-offset-2 hover:text-ink"
          >
            Open the chat to read replies
          </button>
        </p>

        <Promises className="mt-5" autoDelete={autoDelete} />
      </div>

      <PasswordDialog
        open={Boolean(asking)}
        onOpenChange={(open) => !open && setAsking(null)}
        twoFactor={twoFactor}
        sendLabel={asking === "open" ? "Open chat" : "Send"}
        onUnlocked={afterUnlock}
      />
    </main>
  );
}

function GuestHeader({ chat, peer, files, tools, self }) {
  const now = useNow();
  const status = peer?.typing ? "Typing…" : peer?.online ? "Online now" : peer?.seenAt ? `Seen ${timeAgo(peer.seenAt, now)}` : "Away";
  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-grid px-4 py-3 sm:px-5">
      <span className="relative flex size-9 items-center justify-center rounded-full bg-ink text-xs font-semibold text-ground">
        {HOST_NAME[0]}
        <span
          className={cn(
            "absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-surface",
            peer?.online ? "bg-good" : "bg-ink-4",
          )}
        />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-base font-semibold leading-tight">{HOST_NAME}</p>
        <p className={cn("text-xs", peer?.online || peer?.typing ? "text-success" : "text-ink-3")}>
          {status}
          {!peer?.online && " · they get notified"}
        </p>
      </div>
      {chat?.expiresAt && (
        <span className="hidden items-center gap-1 rounded-md bg-sunken px-2 py-1 text-2xs text-ink-2 sm:inline-flex">
          <Timer className="size-[1.2rem]" />
          Deletes in {countdown(chat.expiresAt - now)}
        </span>
      )}
      <div className="flex shrink-0 items-center gap-1">
        {tools}
        {self && <SignOut />}
        <DownloadAll href="/api/transfer/files/zip" count={readyCount(files)} compact className="sm:hidden" />
        <DownloadAll href="/api/transfer/files/zip" count={readyCount(files)} className="hidden sm:inline-flex" />
      </div>
    </div>
  );
}

/** Your own chat only: ends the sign in on this device. */
function SignOut() {
  return (
    <form action={logoutSelf}>
      <Tooltip label="Sign out on this device">
        <button
          type="submit"
          aria-label="Sign out on this device"
          className="flex size-8 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
        >
          <LogOut className="size-[1.4rem]" />
        </button>
      </Tooltip>
    </form>
  );
}

function useUnreadTitle(title) {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    const clear = () => !document.hidden && setUnread(0);
    document.addEventListener("visibilitychange", clear);
    return () => document.removeEventListener("visibilitychange", clear);
  }, []);
  useEffect(() => {
    document.title = unread ? `(${unread}) New message` : title;
  }, [unread, title]);
  return setUnread;
}

/** `self` is your own signed in chat (/me) rather than a visitor on the public link. */
export function GuestTransfer({ linkKey, autoDelete = true, started: startedBefore, self = false, twoFactor = false }) {
  const [started, setStarted] = useState(startedBefore);
  const [initialFiles, setInitialFiles] = useState(null);
  const setUnread = useUnreadTitle(self ? "Send to admin" : "Send files");

  // Signing out re-renders the page without a chat: go back to the first screen.
  const [wasStarted, setWasStarted] = useState(startedBefore);
  if (wasStarted !== startedBefore) {
    setWasStarted(startedBefore);
    if (!startedBefore) {
      setStarted(false);
      setInitialFiles(null);
    }
  }

  if (!started) {
    const onStarted = (files) => {
      setInitialFiles(files);
      setStarted(true);
    };
    return self ? (
      <Compose autoDelete={autoDelete} twoFactor={twoFactor} onStarted={onStarted} />
    ) : (
      <Start linkKey={linkKey} autoDelete={autoDelete} onStarted={onStarted} />
    );
  }

  return (
    <main className="flex h-dvh justify-center p-0 sm:p-4">
      <div className="flex h-full w-full max-w-[76rem] flex-col">
        <div className="min-h-0 flex-1 overflow-hidden bg-surface sm:rounded-2xl sm:shadow-card">
          <Thread
            role="guest"
            syncUrl="/api/transfer/guest/sync"
            messagesUrl="/api/transfer/guest/messages"
            filesUrl="/api/transfer/guest/files"
            zipUrl="/api/transfer/files/zip"
            peerName={HOST_NAME}
            initialFiles={initialFiles}
            onPeerMessages={(messages) => {
              if (!document.hidden) return;
              chime();
              setUnread((count) => count + messages.length);
            }}
            onPeerUnsent={(messages) => setUnread((count) => Math.max(0, count - messages.length))}
            renderHeader={(state) => <GuestHeader {...state} self={self} />}
            renderEnded={(message) => (
              <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                <MessageSquare className="size-[2.4rem] text-ink-4" strokeWidth={1.5} />
                <p className="mt-3 text-sm font-medium">{self ? "You were signed out" : "This chat has ended"}</p>
                <p className="mt-0.5 max-w-[34rem] text-xs text-ink-3">
                  {self ? "The chat was deleted or your sign in on this device ran out." : message}
                </p>
                <Button variant="soft" size="sm" className="mt-4" onClick={() => window.location.reload()}>
                  {self ? "Send again" : "Start a new chat"}
                </Button>
              </div>
            )}
            empty={
              self ? (
                <div className="m-auto max-w-[36rem] text-center">
                  <p className="text-sm font-medium">Signed in on this device</p>
                  <p className="mt-0.5 text-xs text-ink-3">
                    Messages and files you send here land in the Me chat for {HOST_NAME}. Replies show up here too.
                  </p>
                </div>
              ) : (
              <div className="m-auto max-w-[36rem] text-center">
                <p className="text-sm font-medium">You are connected</p>
                <p className="mt-0.5 text-xs text-ink-3">
                  Drop files anywhere here or use the clip to send them. {HOST_NAME} can reply and send files back.
                </p>
              </div>
              )
            }
          />
        </div>
        <Promises className="hidden py-3 sm:flex" autoDelete={autoDelete} />
      </div>
    </main>
  );
}
