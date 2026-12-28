/**
 * Checks the file storage bucket set in .env.local, and lets your site's browsers use it.
 *
 *   npm run storage:check -- https://your-app.vercel.app
 */
import { createHash } from "node:crypto";
import nextEnv from "@next/env";
import { AwsClient } from "aws4fetch";

nextEnv.loadEnvConfig(process.cwd());

const env = (name) => process.env[name]?.trim() || "";
const missing = ["STORAGE_ENDPOINT", "STORAGE_BUCKET", "STORAGE_KEY_ID", "STORAGE_SECRET_KEY"].filter((name) => !env(name));
if (missing.length) {
  console.error(`Missing in .env.local: ${missing.join(", ")}`);
  process.exit(1);
}
let site;
try {
  site = new URL(process.argv[2]).origin;
} catch {
  console.error("Give your site's address: npm run storage:check -- https://your-app.vercel.app");
  process.exit(1);
}

const endpoint = env("STORAGE_ENDPOINT").replace(/\/+$/, "");
const base = /^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`;
const region = env("STORAGE_REGION") || base.match(/\/\/s3\.([\w-]+)\.backblazeb2\.com/)?.[1] || "auto";
const client = new AwsClient({ accessKeyId: env("STORAGE_KEY_ID"), secretAccessKey: env("STORAGE_SECRET_KEY"), service: "s3", region, retries: 1 });
const root = `${base}/${env("STORAGE_BUCKET")}`;
const object = `${root}/transfer/storage-check`;

const signed = async (method) => {
  const url = `${object}?X-Amz-Expires=300`;
  return (await client.sign(url, { method, aws: { signQuery: true } })).url;
};
const allowed = async (method) => {
  const response = await fetch(await signed(method), {
    method: "OPTIONS",
    headers: { origin: site, "access-control-request-method": method },
  });
  return response.ok && [site, "*"].includes(response.headers.get("access-control-allow-origin"));
};

const fail = (message) => {
  console.error(`FAILED  ${message}`);
  process.exit(1);
};

try {
  const put = await fetch(await signed("PUT"), { method: "PUT", body: "ok" });
  if (!put.ok) fail(`The bucket refused a test file (${put.status}). Check the four STORAGE_ values and that the key can write.`);
  const got = await fetch(await signed("GET"));
  if ((await got.text()) !== "ok") fail(`The test file could not be read back (${got.status}).`);
  console.log("OK      The key can write and read");
  const removed = await client.fetch(object, { method: "DELETE" });
  if (!removed.ok) fail(`The key cannot delete files (${removed.status}), so deleted chats would stay in storage.`);
  console.log("OK      The key can delete");

  if (!(await allowed("PUT")) || !(await allowed("GET"))) {
    console.log(`        ${site} is not allowed yet, adding it...`);
    const rule = [site, "http://localhost:3123"].map((origin) => `<AllowedOrigin>${origin}</AllowedOrigin>`).join("");
    const body = `<CORSConfiguration><CORSRule>${rule}<AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3600</MaxAgeSeconds></CORSRule></CORSConfiguration>`;
    const set = await client.fetch(`${root}?cors=`, {
      method: "PUT",
      body,
      headers: { "content-type": "application/xml", "content-md5": createHash("md5").update(body).digest("base64") },
    });
    if (!set.ok) fail(`The key may not change CORS (${set.status}). Add the CORS rule from the README in the bucket's settings, then run this again.`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    if (!(await allowed("PUT")) || !(await allowed("GET"))) fail("The CORS rule was saved but is not active yet. Run this again in a minute.");
  }
  console.log(`OK      Browsers on ${site} can upload and download`);
  console.log("\nStorage is ready. Add the same STORAGE_ values on Vercel and redeploy.");
} catch (error) {
  fail(`Could not reach ${base}: ${error.cause?.code || error.message}`);
}
