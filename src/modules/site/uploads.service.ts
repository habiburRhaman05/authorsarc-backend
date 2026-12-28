import type { AppContext } from "../../context.ts";
import { authorOf } from "../authors/authors.lookup.ts";
import { recordEvent } from "../authors/authors.repository.ts";
import { AppError } from "../../shared/errors.ts";

const UPLOAD_TYPES = new Map([["image/jpeg", "jpg"], ["image/png", "png"], ["image/webp", "webp"]]);

export const UPLOAD_KINDS = new Set(["cover", "backCover", "photo", "logo", "favicon", "ogImage", "leadMagnetCover"]);

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/** Stores an image in the media library and returns its public link; the dashboard then saves it on the book or the site. */
export async function uploadAuthorImage(app: AppContext, email: string, kind: string, file: { data: Uint8Array; contentType: string }): Promise<{ url: string }> {
  await authorOf(app, email);
  if (!UPLOAD_KINDS.has(kind)) throw new AppError(400, "Unknown image type.");
  const extension = UPLOAD_TYPES.get(file.contentType);
  if (!extension) throw new AppError(400, "Please upload a JPG, PNG or WebP image.");
  if (file.data.length === 0) throw new AppError(400, "That file is empty.");
  if (file.data.length > MAX_UPLOAD_BYTES) throw new AppError(400, "That image is too large (8 MB at most).");
  const name = `${kind}-${Date.now()}.${extension}`;
  const result = await app.ghl.uploadMedia({ data: file.data, fileName: name, name, contentType: file.contentType }, { flow: "dashboard-upload", email });
  if (!result.url) throw new AppError(503, "We couldn't store that image right now. Please try again in a minute.");
  await recordEvent(app.db, email, "image_uploaded", { kind });
  return { url: result.url };
}
