import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { del, get, put } from "@vercel/blob";
import { storageDriver } from "@/lib/env";

export type StorageMeta = { size: number; contentType?: string };

function localRoot(): string {
  return resolve(/* turbopackIgnore: true */ process.env.STORAGE_LOCAL_ROOT || "./.data/content");
}

function localPath(key: string): string {
  if (!key || key.startsWith("/") || key.includes("\0") || isAbsolute(key)) {
    throw new Error("invalid storage key");
  }
  const root = localRoot();
  const target = resolve(root, key);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error("storage key escapes root");
  }
  return target;
}

function streamOf(path: string): ReadableStream<Uint8Array> {
  return Readable.toWeb(
    createReadStream(/* turbopackIgnore: true */ path),
  ) as ReadableStream<Uint8Array>;
}

export async function storagePut(
  key: string,
  data: Uint8Array | string,
  contentType = "application/octet-stream",
): Promise<void> {
  if (storageDriver() === "vercel-blob") {
    const body = typeof data === "string" ? data : Buffer.from(data);
    await put(key, body, {
      access: "private",
      contentType,
      addRandomSuffix: false,
      allowOverwrite: true,
    });
    return;
  }
  const target = localPath(key);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
}

export async function storageGet(
  key: string,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number; contentType?: string }> {
  if (storageDriver() === "vercel-blob") {
    const result = await get(key, { access: "private" });
    if (!result || !result.stream) throw new Error("object not found");
    return {
      stream: result.stream as ReadableStream<Uint8Array>,
      size: result.blob.size,
      contentType: result.blob.contentType,
    };
  }
  const target = localPath(key);
  const info = await stat(/* turbopackIgnore: true */ target);
  return { stream: streamOf(target), size: info.size };
}

export async function storageGetBytes(key: string): Promise<Uint8Array> {
  const { stream } = await storageGet(key);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      length += value.byteLength;
    }
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function storageRange(
  key: string,
  start: number,
  endInclusive: number,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number }> {
  if (storageDriver() === "vercel-blob") {
    // Private Blob's SDK path does not expose a range request. Return the full
    // object; the caller must not claim a partial response.
    const full = await storageGet(key);
    return { stream: full.stream, size: full.size };
  }
  const target = localPath(key);
  const info = await stat(/* turbopackIgnore: true */ target);
  return {
    stream: Readable.toWeb(
      createReadStream(/* turbopackIgnore: true */ target, { start, end: endInclusive }),
    ) as ReadableStream<Uint8Array>,
    size: info.size,
  };
}

export async function storageDelete(key: string): Promise<void> {
  if (storageDriver() === "vercel-blob") {
    await del(key);
    return;
  }
  await rm(localPath(key), { force: true });
}

export async function storageCheck(): Promise<void> {
  const key = `_health/${randomUUID()}.txt`;
  await storagePut(key, "ok", "text/plain");
  const bytes = await storageGetBytes(key);
  await storageDelete(key);
  if (new TextDecoder().decode(bytes) !== "ok") throw new Error("storage round-trip failed");
}

export function contentTypeForKey(key: string): string {
  const ext = extname(key).toLowerCase();
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".pdf": "application/pdf",
    ".woff2": "font/woff2",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".wav": "audio/wav",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
  };
  return types[ext] || "application/octet-stream";
}
