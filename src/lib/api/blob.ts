import { del, list } from "@vercel/blob";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import sharp from "sharp";
import { NextResponse } from "next/server";
import { getAuthenticatedUser, unauthorized } from "@/lib/api/auth-context";
import {
  deleteR2Object,
  getR2KeyFromPublicUrl,
  isR2PublicUrl,
  listR2Objects,
  putR2Object,
} from "@/lib/api/r2";

const MAX_IMAGE_SIZE = 10 * 1024 * 1024;
const PENDING_IMAGE_PREFIX = "pending/products/";
const PENDING_IMAGE_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"];

function errorResponse(message: string, status = 400, code = "BAD_REQUEST") {
  return NextResponse.json({ ok: false, error: code, message }, { status });
}

function isAllowedImageStorageUrl(value: string) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      (url.hostname.endsWith("vercel-storage.com") ||
        url.hostname.endsWith("blob.vercel-storage.com") ||
        isR2PublicUrl(value));
  } catch {
    return false;
  }
}

function isBlockedHost(hostname: string) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host === "::1" ||
      host.startsWith("127.") || host.startsWith("10.") ||
      host.startsWith("192.168.") || host.startsWith("169.254.")) return true;
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((part) => /^\d+$/.test(part))) {
    const [a, b] = parts.map(Number);
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

function getR2UploadDiagnostic(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === "R2_NOT_CONFIGURED") return "R2_NOT_CONFIGURED";
  const requestFailure = message.match(/^R2_REQUEST_FAILED_(\\d{3})$/);
  if (requestFailure) return "R2_REQUEST_FAILED_" + requestFailure[1];
  if (error instanceof TypeError || message === "AbortError" || message === "TimeoutError") {
    return "R2_NETWORK_ERROR";
  }
  return "R2_UPLOAD_FAILED";
}

export async function uploadPendingR2Image(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();

  try {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return errorResponse("Selecciona una imagen.");
    if (!ALLOWED_IMAGE_TYPES.includes(file.type)) return errorResponse("La imagen no tiene un formato compatible.");
    if (file.size <= 0 || file.size > MAX_IMAGE_SIZE) return errorResponse("La imagen supera el máximo de 10 MB.");

    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "image.webp";
    const key = PENDING_IMAGE_PREFIX + user.id + "/" + crypto.randomUUID() + "-" + safeName;
    const result = await putR2Object(key, Buffer.from(await file.arrayBuffer()), file.type);
    return NextResponse.json({ ok: true, blob: { url: result.url } });
  } catch (error) {
    const diagnostic = getR2UploadDiagnostic(error);
    console.error("[R2_UPLOAD]", diagnostic, error);
    return NextResponse.json({
      ok: false,
      error: "UPLOAD_ERROR",
      diagnostic,
      message: "No pudimos subir la imagen a Cloudflare R2.",
    }, { status: 500 });
  }
}

// Legacy endpoint retained so old clients/deployments can still finish Vercel Blob uploads.
export async function prepareBlobUpload(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  try {
    const body = (await request.json()) as HandleUploadBody;
    const jsonResponse = await handleUpload({
      request,
      body,
      onBeforeGenerateToken: async (pathname) => {
        const expectedPrefix = PENDING_IMAGE_PREFIX + user.id + "/";
        const filename = pathname.startsWith(expectedPrefix) ? pathname.slice(expectedPrefix.length) : "";
        if (!filename || filename.includes("/") || filename.includes("\\") ||
            filename === "." || filename === "..") throw new Error("INVALID_PENDING_PRODUCT_IMAGE_PATH");
        return { allowedContentTypes: ALLOWED_IMAGE_TYPES, maximumSizeInBytes: MAX_IMAGE_SIZE, addRandomSuffix: true };
      },
    });
    return NextResponse.json(jsonResponse);
  } catch (error) {
    console.error("[BLOB_UPLOAD]", error);
    return errorResponse("No pudimos preparar la subida de la imagen.", 500, "UPLOAD_ERROR");
  }
}

export async function importImageFromUrl(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
    if (!rawUrl) return errorResponse("Introduce una URL de imagen.");
    const source = new URL(rawUrl);
    if ((source.protocol !== "http:" && source.protocol !== "https:") || isBlockedHost(source.hostname)) {
      return errorResponse("No podemos importar imágenes desde esa dirección.", 400, "BLOCKED_URL");
    }
    const response = await fetch(source, {
      signal: AbortSignal.timeout(15_000),
      headers: { Accept: "image/*" },
    });
    if (!response.ok) return errorResponse("No pudimos descargar la imagen desde esa URL.", 400, "IMAGE_FETCH_FAILED");
    const contentType = response.headers.get("content-type")?.split(";")[0].toLowerCase() ?? "";
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (!ALLOWED_IMAGE_TYPES.includes(contentType)) return errorResponse("La URL no contiene una imagen compatible.", 400, "INVALID_IMAGE_TYPE");
    if (contentLength && contentLength > MAX_IMAGE_SIZE) return errorResponse("La imagen supera el máximo de 10 MB.", 400, "IMAGE_TOO_LARGE");
    const originalBuffer = Buffer.from(await response.arrayBuffer());
    if (originalBuffer.byteLength > MAX_IMAGE_SIZE) return errorResponse("La imagen supera el máximo de 10 MB.", 400, "IMAGE_TOO_LARGE");

    let uploadBuffer = originalBuffer;
    let uploadContentType = contentType;
    let extension = contentType.split("/")[1] || "jpg";
    if (contentType !== "image/gif") {
      const optimized = await sharp(originalBuffer).rotate().resize({
        width: 1600, height: 1600, fit: "inside", withoutEnlargement: true,
      }).webp({ quality: 84 }).toBuffer();
      if (optimized.length < originalBuffer.length) {
        uploadBuffer = optimized;
        uploadContentType = "image/webp";
        extension = "webp";
      }
    }
    const key = PENDING_IMAGE_PREFIX + user.id + "/imported-" + Date.now() + "." + extension;
    const image = await putR2Object(key, uploadBuffer, uploadContentType);
    return NextResponse.json({ ok: true, blob: { url: image.url } });
  } catch (error) {
    console.error("[R2_IMPORT_URL]", error);
    return errorResponse("No pudimos importar esa imagen.", 500, "IMPORT_ERROR");
  }
}

export function isPendingProductImageUrl(value: string, userId: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    if (!url.hostname.endsWith("vercel-storage.com") &&
        !url.hostname.endsWith("blob.vercel-storage.com") &&
        !isR2PublicUrl(value)) return false;
    const pathname = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    return pathname.startsWith(PENDING_IMAGE_PREFIX + userId + "/");
  } catch {
    return false;
  }
}

async function cleanupR2Pending(prefix: string, cutoff: number) {
  const expired = (await listR2Objects(prefix)).filter((item) => item.lastModified.getTime() < cutoff);
  await Promise.all(expired.map((item) => deleteR2Object(item.key)));
  return expired.length;
}

export async function cleanupPendingProductImagesForUser(userId: string, maxAgeMs = PENDING_IMAGE_MAX_AGE_MS) {
  const prefix = PENDING_IMAGE_PREFIX + userId + "/";
  const cutoff = Date.now() - maxAgeMs;
  let cursor: string | undefined;
  let deleted = await cleanupR2Pending(prefix, cutoff);
  do {
    const result = await list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    const expired = result.blobs.filter((blob) => new Date(blob.uploadedAt).getTime() < cutoff);
    if (expired.length) {
      await del(expired.map((blob) => blob.url));
      deleted += expired.length;
    }
    cursor = result.hasMore ? result.cursor : undefined;
  } while (cursor);
  return deleted;
}

export async function cleanupPendingProductImages(maxAgeMs = PENDING_IMAGE_MAX_AGE_MS) {
  const cutoff = Date.now() - maxAgeMs;
  let deleted = await cleanupR2Pending(PENDING_IMAGE_PREFIX, cutoff);
  let cursor: string | undefined;
  do {
    const result = await list({ prefix: PENDING_IMAGE_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
    const expired = result.blobs.filter((blob) => new Date(blob.uploadedAt).getTime() < cutoff);
    if (expired.length) {
      await del(expired.map((blob) => blob.url));
      deleted += expired.length;
    }
    cursor = result.hasMore ? result.cursor : undefined;
  } while (cursor);
  return deleted;
}

export async function cleanupCurrentUserPendingImages(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  try {
    const deleted = await cleanupPendingProductImagesForUser(user.id);
    return NextResponse.json({ ok: true, deleted });
  } catch (error) {
    console.error("[BLOB_PENDING_CLEANUP]", error);
    return errorResponse("No pudimos limpiar las imágenes temporales.", 500, "CLEANUP_ERROR");
  }
}

export async function deleteBlob(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url || !isAllowedImageStorageUrl(url)) return errorResponse("La imagen no pertenece al almacenamiento de TrendinShop.");
    if (!isPendingProductImageUrl(url, user.id)) return errorResponse("Solo se pueden eliminar imágenes temporales desde esta ruta.", 403, "FORBIDDEN");
    if (isR2PublicUrl(url)) {
      const key = getR2KeyFromPublicUrl(url);
      if (!key) return errorResponse("La imagen no pertenece al almacenamiento de TrendinShop.");
      await deleteR2Object(key);
    } else {
      await del(url);
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[IMAGE_DELETE]", error);
    return errorResponse("No pudimos eliminar la imagen.", 500, "DELETE_ERROR");
  }
}
