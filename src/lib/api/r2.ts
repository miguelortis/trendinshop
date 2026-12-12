import { createHash, createHmac } from "node:crypto";

const REGION = "auto";
const SERVICE = "s3";

function config() {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = process.env.R2_BUCKET_NAME?.trim();
  const publicUrl = process.env.R2_PUBLIC_URL?.trim().replace(/\/$/, "");

  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicUrl) {
    throw new Error("R2_NOT_CONFIGURED");
  }

  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  return { accountId, accessKeyId, secretAccessKey, bucket, publicUrl, endpoint };
}

function sha256(value: Uint8Array | string) {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: Uint8Array | string, value: string) {
  return createHmac("sha256", key).update(value).digest();
}

function encodePath(value: string) {
  return value.split("/").map(encodeURIComponent).join("/");
}

function encodeQuery(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );
}

async function signedRequest(
  method: "PUT" | "GET" | "DELETE",
  key?: string,
  body: Uint8Array = Buffer.alloc(0),
  extraHeaders: Record<string, string> = {},
  query: Record<string, string> = {},
) {
  const cfg = config();
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const host = new URL(cfg.endpoint).host;
  const canonicalUri = `/${cfg.bucket}${key ? "/" + encodePath(key) : ""}`;
  const canonicalQuery = Object.entries(query)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => encodeQuery(name) + "=" + encodeQuery(value))
    .join("&");
  const payloadHash = sha256(body);
  const headers: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...Object.fromEntries(
      Object.entries(extraHeaders).map(([name, value]) => [name.toLowerCase(), value.trim()]),
    ),
  };
  const sortedNames = Object.keys(headers).sort();
  const canonicalHeaders = sortedNames.map((name) => name + ":" + headers[name] + "\n").join("");
  const signedHeaders = sortedNames.join(";");
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256(canonicalRequest),
  ].join("\n");
  const dateKey = hmac("AWS4" + cfg.secretAccessKey, dateStamp);
  const regionKey = hmac(dateKey, REGION);
  const serviceKey = hmac(regionKey, SERVICE);
  const signingKey = hmac(serviceKey, "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const url = cfg.endpoint + canonicalUri + (canonicalQuery ? "?" + canonicalQuery : "");

  const requestHeaders: Record<string, string> = { ...headers, authorization };
  delete requestHeaders.host;
  const response = await fetch(url, {
    method,
    headers: requestHeaders,
    body: method === "GET" || method === "DELETE" ? undefined : new Uint8Array(body),
    cache: "no-store",
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("[R2_REQUEST]", method, response.status, detail.slice(0, 500));
    throw new Error("R2_REQUEST_FAILED_" + response.status);
  }

  return response;
}

export function isR2PublicUrl(value: string) {
  try {
    const { publicUrl } = config();
    return new URL(value).origin === new URL(publicUrl).origin;
  } catch {
    return false;
  }
}

export function getR2KeyFromPublicUrl(value: string) {
  if (!isR2PublicUrl(value)) return null;
  try {
    const url = new URL(value);
    return decodeURIComponent(url.pathname.replace(/^\\/+/, ""));
  } catch {
    return null;
  }
}

export function r2PublicUrl(key: string) {
  const { publicUrl } = config();
  return publicUrl + "/" + encodePath(key);
}

export async function putR2Object(key: string, body: Buffer, contentType: string) {
  await signedRequest("PUT", key, body, { "content-type": contentType });
  return { key, url: r2PublicUrl(key) };
}

export async function copyR2Object(sourceKey: string, destinationKey: string) {
  const { bucket } = config();
  const copySource = "/" + bucket + "/" + encodePath(sourceKey);
  await signedRequest("PUT", destinationKey, Buffer.alloc(0), {
    "x-amz-copy-source": copySource,
  });
  return { key: destinationKey, url: r2PublicUrl(destinationKey) };
}

export async function deleteR2Object(key: string) {
  await signedRequest("DELETE", key);
}

export async function deleteR2Urls(urls: string[]) {
  const keys = urls.map(getR2KeyFromPublicUrl).filter((key): key is string => Boolean(key));
  await Promise.all(keys.map(deleteR2Object));
  return keys.length;
}

export async function listR2Objects(prefix: string) {
  const response = await signedRequest("GET", undefined, Buffer.alloc(0), {}, {
    "list-type": "2",
    prefix,
  });
  const xml = await response.text();
  const objects: { key: string; lastModified: Date }[] = [];
  const blocks = xml.match(/<Contents>[\\s\\S]*?<\\/Contents>/g) ?? [];

  for (const block of blocks) {
    const keyMatch = block.match(/<Key>([\\s\\S]*?)<\\/Key>/);
    const dateMatch = block.match(/<LastModified>([\\s\\S]*?)<\\/LastModified>/);
    if (!keyMatch || !dateMatch) continue;
    const key = keyMatch[1]
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
    objects.push({ key, lastModified: new Date(dateMatch[1]) });
  }

  return objects;
}
