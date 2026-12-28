export const RETENTION_DAYS = 7;
export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
/** Deleted chats wait this long in Recently deleted before they are gone for good. */
export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * 24 * 60 * 60 * 1000;
export const CHUNK_SIZE = 3 * 1024 * 1024;
/**
 * For now, while files pass through Vercel's free 10 GB: small files only, and no videos.
 * Once a storage bucket is set up (see README), raise this to 2 * 1024 ** 3 and set ALLOW_VIDEOS to true.
 */
export const MAX_FILE_BYTES = 25 * 1024 ** 2;
export const ALLOW_VIDEOS = false;
export const FILE_RULE = "No videos for now, up to 25 MB each.";
const VIDEO_NAME = /\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|mpe?g|3gp|3g2|mts|m2ts|ogv)$/i;

/** Why the chat does not take this file, or null when it does. */
export function refusal({ name, type, size = 0 }) {
  if (!ALLOW_VIDEOS && (/^video\//i.test(type ?? "") || VIDEO_NAME.test(name ?? ""))) {
    return "Videos can't be sent here for now.";
  }
  return size > MAX_FILE_BYTES ? "Files can be up to 25 MB each for now." : null;
}
export const GUEST_QUOTA_BYTES = 3 * 1024 ** 3;
export const MAX_MESSAGE = 4000;
/** Grok sends long answers as plain text, so its messages get a much higher cap. */
export const MAX_AGENT_MESSAGE = 200_000;
export const MAX_NAME = 60;
export const ONLINE_MS = 20_000;
export const TYPING_MS = 6_000;
export const HOST_NAME = "Admin";
export const INLINE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];
export const PREVIEW_MAX_BYTES = 12 * 1024 * 1024;
