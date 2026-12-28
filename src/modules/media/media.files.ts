import { createWriteStream, openAsBlob, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";

/*
 * Receives a picture or video and stores it in AuthorsARC's GHL media storage. The type is read from the file itself,
 * never from its name. SVG is refused: it can carry scripts. The file goes through a temporary file, not through memory.
 */

const MB = 1024 * 1024;
export const MAX_IMAGE_MB = 10;
export const MAX_VIDEO_MB = 100;
export type MediaKind = "image" | "video";

const TYPES = {
  jpg: { kind: "image", mime: "image/jpeg" }, png: { kind: "image", mime: "image/png" }, webp: { kind: "image", mime: "image/webp" },
  gif: { kind: "image", mime: "image/gif" }, avif: { kind: "image", mime: "image/avif" },
  mp4: { kind: "video", mime: "video/mp4" }, webm: { kind: "video", mime: "video/webm" },
} as const satisfies Record<string, { kind: MediaKind; mime: string }>;

export function fileTypeOf(head: Buffer): keyof typeof TYPES | undefined {
  const ascii = (from: number, to: number) => head.subarray(from, to).toString("latin1");
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "gif";
  if (ascii(0, 4) === "\x1aE\xdf\xa3" && ascii(0, 64).includes("webm")) return "webm";
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (brand === "avif" || brand === "avis") return "avif";
    // iPhone photos (heic, mif1) and QuickTime videos do not play in every browser.
    if (/^(isom|iso\d|mp4\d|avc1|M4V |M4VP|dash|MSNV)$/.test(brand)) return "mp4";
  }
  return undefined;
}

export interface StoredFile { url: string; kind: MediaKind; name: string; size: number }

export async function receiveFile(app: AppContext, request: FastifyRequest, options: { kinds: readonly MediaKind[]; by: string }): Promise<StoredFile> {
  if (!request.isMultipart()) throw new AppError(400, "Send the file as a form upload.");
  const maxMb = options.kinds.includes("video") ? MAX_VIDEO_MB : MAX_IMAGE_MB;
  const part = await request.file({ limits: { fileSize: maxMb * MB, files: 1 } });
  if (!part) throw new AppError(400, "No file received.");
  const dir = await fs.mkdtemp(path.join(tmpdir(), "authorsarc-upload-"));
  try {
    const temp = path.join(dir, "file");
    await pipeline(part.file, createWriteStream(temp, { mode: 0o600 }));
    if (part.file.truncated) throw new AppError(413, `That file is too large (${maxMb} MB at most).`);
    const type = fileTypeOf(await headOf(temp));
    const wanted = options.kinds.includes("video") ? "a picture (JPG, PNG, WebP, AVIF, GIF) or a video (MP4, WebM)" : "a picture (JPG, PNG, WebP, AVIF, GIF)";
    if (!type || !options.kinds.includes(TYPES[type].kind)) throw new AppError(400, `Please upload ${wanted}.`);
    const { kind, mime } = TYPES[type];
    const { size } = await fs.stat(temp);
    if (kind === "image" && size > MAX_IMAGE_MB * MB) throw new AppError(413, `That picture is too large (${MAX_IMAGE_MB} MB at most).`);

    const base = part.filename.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[^\p{L}\p{N} _()-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 100) || kind;
    const url = await sendToGhl(app, { data: await openAsBlob(temp, { type: mime }), fileName: `${base}.${type}`, name: `${base}.${type}`, contentType: mime }, options.by);
    return { url, kind, name: base, size };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function sendToGhl(app: AppContext, file: Parameters<AppContext["ghl"]["uploadMedia"]>[0], by: string): Promise<string> {
  try {
    const result = await app.ghl.uploadMedia(file, { flow: "admin-upload", email: by });
    if (result.url && /^https?:\/\//.test(result.url)) return result.url;
    app.log.error({ status: result.status, message: result.message }, "GHL refused a media upload");
    if (result.status === 401 || result.status === 403) throw new AppError(503, "GoHighLevel does not allow uploads yet. Its access token needs the media permission.", { code: "media_not_allowed" });
  } catch (error) {
    if (error instanceof AppError) throw error;
    app.log.error({ message: errorMessage(error) }, "media upload failed");
  }
  throw new AppError(503, "The media storage did not answer. Please try again in a minute.");
}

async function headOf(file: string): Promise<Buffer> {
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buffer, 0, 64, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
