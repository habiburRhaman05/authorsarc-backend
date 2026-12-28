import type { AppContext } from "../../context.ts";
import { authorOf } from "../authors/authors.lookup.ts";
import { fanDownloadCounts } from "../lead-magnet/downloads.service.ts";
import { tierOf } from "../plans/plans.access.ts";

export async function listFans(app: AppContext, email: string, options: { page: number; query?: string | undefined }) {
  const author = await authorOf(app, email);
  if (!author.locationId) return { fans: [], total: 0, page: 1 };
  const page = Math.max(1, Math.min(500, options.page));
  const result = await app.ghl.listFans(author.locationId, { page, limit: 25, query: options.query?.slice(0, 100) }, { flow: "fans", email });
  // Free-book downloads per fan (Momentum): from our own records, no extra GHL calls.
  const counts = tierOf(author) === "momentum" ? await fanDownloadCounts(app, email, result.fans.map((fan) => fan.id)) : {};
  return { ...result, fans: result.fans.map((fan) => ({ ...fan, downloads: counts[fan.id] ?? 0 })), page };
}
