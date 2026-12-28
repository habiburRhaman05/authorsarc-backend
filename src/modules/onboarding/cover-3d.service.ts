import type { AppContext } from "../../context.ts";
import { getAuthor, recordEvent, updateAuthor } from "../authors/authors.repository.ts";
import { normEmail } from "../../shared/links.ts";

export interface Cover3dResult {
  ok: boolean;
  /** Text in the same shape the Make scenario answered with. */
  message: string;
  url?: string;
}

interface SourceImage {
  data: Uint8Array;
  fileName: string;
  contentType: string;
}

async function loadSource(app: AppContext, cover: string): Promise<SourceImage | undefined> {
  if (cover.startsWith("data:")) {
    const header = cover.slice(0, cover.indexOf(","));
    if (header.includes("image/gif")) return undefined;
    const contentType = /^data:([^;,]+)/.exec(header)?.[1] ?? "image/jpeg";
    return { data: Buffer.from(cover.slice(cover.indexOf(",") + 1), "base64"), fileName: "cover.jpg", contentType };
  }
  if (cover.startsWith("https") && !cover.includes("placehold.co") && !cover.includes(".gif")) {
    const response = await app.fetch(cover, { signal: AbortSignal.timeout(40_000) });
    if (!response.ok) throw new Error(`Could not download the cover (${response.status})`);
    const contentType = response.headers.get("content-type") ?? "image/jpeg";
    if (contentType.includes("gif")) return undefined;
    const fileName = new URL(cover).pathname.split("/").pop() || "cover.jpg";
    return { data: new Uint8Array(await response.arrayBuffer()), fileName, contentType };
  }
  return undefined;
}

/**
 * 3D cover: turns the author's flat cover into a 3D mockup with AI, uploads it to GHL media,
 * stores the URL and sends it to the data feed.
 */
export async function makeCover3d(app: AppContext, emailInput: string): Promise<Cover3dResult> {
  const email = normEmail(emailInput);
  const author = await getAuthor(app.db, email);
  if (!author) return { ok: false, message: "skipped: unknown author" };

  const cover = author.coverFinal || author.coverUrl || "";
  const source = cover === "" ? undefined : await loadSource(app, cover);
  if (!source) return { ok: false, message: "skipped: no usable cover image" };

  const ctx = { flow: "cover-3d", email };
  const image = await app.ai.makeCover3d(source);
  const upload = await app.ghl.uploadMedia(
    {
      data: image,
      fileName: `cover3d-${app.now().toISOString().replace(/\D/g, "").slice(0, 14)}.png`,
      name: `cover3d-${email.replaceAll("@", "-").replaceAll("+", "-")}.png`,
      contentType: "image/png",
    },
    ctx,
  );

  const message = `status=${upload.status} url=${upload.url ?? ""} msg=${upload.message ?? ""}`;
  if (!upload.url) return { ok: false, message };

  await updateAuthor(app.db, email, { cover3d: upload.url });
  await app.feed.send({ mode: "merge", email, book_cover_3d: upload.url });
  await recordEvent(app.db, email, "cover_3d", { url: upload.url });
  return { ok: true, message, url: upload.url };
}
