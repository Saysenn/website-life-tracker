import "server-only";
import { AwsClient } from "aws4fetch";
import { HttpError } from "./access";

/*
 * File storage outside the app: any S3 compatible bucket (Cloudflare R2, Backblaze B2). Browsers send and
 * fetch the bytes straight from it with short-lived signed links, so none of them pass through Vercel.
 * With the STORAGE_ variables unset, files go through the app into the database as before.
 */

/** S3 parts must be at least 5 MB, all the same size but the last. */
export const BUCKET_PART_SIZE = 8 * 1024 * 1024;
/** Unfinished uploads are cleared after 6 hours, so their links need not live longer. */
const UPLOAD_LINK_SECONDS = 6 * 60 * 60;
const DOWNLOAD_LINK_SECONDS = 60 * 60;
/** How long a browser may reuse the redirect to a preview: always less than the link itself lasts. */
export const PREVIEW_REDIRECT_SECONDS = 50 * 60;

const env = (name) => process.env[name]?.trim() || "";

let cached;

function config() {
  if (cached !== undefined) return cached;
  const endpoint = env("STORAGE_ENDPOINT").replace(/\/+$/, "");
  const bucket = env("STORAGE_BUCKET");
  const accessKeyId = env("STORAGE_KEY_ID");
  const secretAccessKey = env("STORAGE_SECRET_KEY");
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return (cached = null);
  const base = /^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`;
  // Backblaze names its region in the address; R2 takes "auto".
  const region = env("STORAGE_REGION") || base.match(/\/\/s3\.([\w-]+)\.backblazeb2\.com/)?.[1] || "auto";
  cached = { root: `${base}/${bucket}`, client: new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region, retries: 3 }) };
  return cached;
}

export const bucketOn = () => Boolean(config());

/** Kept under the free 10 GB by default, because storage past that is billed. */
export const bucketLimitBytes = () => (Number(env("STORAGE_LIMIT_GB")) || 9) * 1024 ** 3;

const unavailable = () => new HttpError(502, "File storage is not answering. Try again in a moment.");

function urlFor(id, params = {}) {
  const settings = config();
  if (!settings) throw unavailable();
  const url = new URL(`${settings.root}/transfer/${id}`);
  Object.entries(params).forEach(([name, value]) => url.searchParams.set(name, value));
  return url;
}

async function send(method, id, params, { body, headers, allow = [] } = {}) {
  const url = urlFor(id, params);
  let response;
  try {
    response = await config().client.fetch(url, { method, body, headers, cache: "no-store" });
  } catch (error) {
    console.error("Storage request failed", method, error);
    throw unavailable();
  }
  if (response.ok || allow.includes(response.status)) return response;
  console.error("Storage refused a request", method, response.status, (await response.text()).slice(0, 300));
  throw unavailable();
}

async function signed(method, id, params, seconds) {
  const url = urlFor(id, { ...params, "X-Amz-Expires": String(seconds) });
  const request = await config().client.sign(url, { method, aws: { signQuery: true } });
  return request.url.replace(/\+/g, "%20");
}

const tag = (xml, name) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] ?? "";

export async function startUpload(id) {
  const xml = await (await send("POST", id, { uploads: "" })).text();
  const uploadId = tag(xml, "UploadId");
  if (!uploadId) throw unavailable();
  return uploadId;
}

/** Links the browser sends each part to, keyed by part index. */
export async function partLinks(id, uploadId, indexes) {
  const links = await Promise.all(
    indexes.map((index) => signed("PUT", id, { partNumber: String(index + 1), uploadId }, UPLOAD_LINK_SECONDS)),
  );
  return Object.fromEntries(indexes.map((index, at) => [index, links[at]]));
}

/** Parts the bucket holds so far, or null when the upload is no longer open. */
export async function uploadedParts(id, uploadId) {
  const response = await send("GET", id, { uploadId, "max-parts": "1000" }, { allow: [404] });
  if (response.status === 404) return null;
  const xml = await response.text();
  return [...xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map(([, part]) => ({
    index: Number(tag(part, "PartNumber")) - 1,
    size: Number(tag(part, "Size")),
    etag: tag(part, "ETag"),
  }));
}

export async function finishUpload(id, uploadId, parts) {
  const body = `<CompleteMultipartUpload>${[...parts]
    .sort((a, b) => a.index - b.index)
    .map((part) => `<Part><PartNumber>${part.index + 1}</PartNumber><ETag>${part.etag}</ETag></Part>`)
    .join("")}</CompleteMultipartUpload>`;
  const response = await send("POST", id, { uploadId }, { body, headers: { "content-type": "application/xml" } });
  // S3 can answer 200 and still carry an error in the body.
  if (/<Error>/.test(await response.text())) throw unavailable();
}

export async function storedSize(id) {
  const response = await send("HEAD", id, {}, { allow: [404] });
  return response.status === 404 ? null : Number(response.headers.get("content-length"));
}

/** Removes a file, and any unfinished upload of it. Fine when it is already gone. */
export async function removeStored(id, uploadId, unfinished) {
  if (unfinished) await send("DELETE", id, { uploadId }, { allow: [404] });
  await send("DELETE", id, {}, { allow: [404] });
}

export function downloadLink(id, { type, disposition }) {
  return signed(
    "GET",
    id,
    {
      "response-content-type": type,
      "response-content-disposition": disposition,
      "response-cache-control": "private, max-age=86400, immutable",
    },
    DOWNLOAD_LINK_SECONDS,
  );
}

/** For the few jobs that need the bytes on the server (the agent API). */
export async function readStored(id) {
  return (await send("GET", id, {})).body;
}
