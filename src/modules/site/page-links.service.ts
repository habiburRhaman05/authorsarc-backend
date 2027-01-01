import { pollUntil, type AppContext } from "../../context.ts";

/**
 * Every sub-account gets its own copy of the template pages, each with its own id. The template's menu and
 * buttons use these custom values ({{ custom_values.page_books_url }} ...) so they open THIS site's pages,
 * not the template's.
 */
export const PAGE_LINK_LABELS = {
  home: "Page Home Url",
  books: "Page Books Url",
  aboutBook: "Page About Book Url",
  aboutAuthor: "Page About Author Url",
  contact: "Page Contact Url",
  privacy: "Page Privacy Url",
  terms: "Page Terms Url",
  reviews: "Page Reviews Url",
} as const;

type Slot = keyof typeof PAGE_LINK_LABELS;

const PREVIEW = "https://sites.leadconnectorhq.com/preview/";

/** Which template page a GHL page is, judged by its name ("AuthorsARC-Creative-About-The-Book", "books", ...). Home comes first in the list. */
export function classifyPages(pages: Array<{ id: string; name: string }>): Partial<Record<Slot, string>> {
  const found: Partial<Record<Slot, string>> = {};
  const put = (slot: Slot, id: string): void => {
    if (found[slot] === undefined) found[slot] = id;
  };
  const rest: string[] = [];
  for (const page of pages) {
    const name = page.name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    // Old pages left in a template ("About the Book - old design") are never linked.
    if (/\b(old|unused)\b/.test(name)) continue;
    const terms = /\bterms\b/.test(name), privacy = /\b(privacy|policy)\b/.test(name);
    // One combined legal page ("Privacy Policy and Terms") fills both links.
    if (terms || privacy) {
      if (terms) put("terms", page.id);
      if (privacy) put("privacy", page.id);
    } else if (/\breviews?\b/.test(name)) put("reviews", page.id);
    else if (/\bcontact\b/.test(name)) put("contact", page.id);
    else if (/\bauthor\b/.test(name)) put("aboutAuthor", page.id);
    else if (/\babout\b/.test(name) && /\bbooks?\b/.test(name)) put("aboutBook", page.id);
    else if (/\bbooks\b/.test(name) || /\bbuy\b.*\bbook\b/.test(name)) put("books", page.id);
    else if (/\bhome\b/.test(name)) put("home", page.id);
    else rest.push(page.id);
  }
  // Only one legal page: it fills both links, whatever its name.
  const legal = found.privacy ?? found.terms;
  if (legal !== undefined) {
    put("privacy", legal);
    put("terms", legal);
  }
  // Styles whose home page has no "home" in its name ("AuthorsARC Bold"): the first page that is nothing else.
  if (found.home === undefined && rest[0] !== undefined) found.home = rest[0];
  return found;
}

/** Writes "Page * Url" custom values for a sub-account (create if missing, update if the page changed). Returns the labels written. */
export async function writePageLinks(app: AppContext, locationId: string, email: string): Promise<string[]> {
  const ctx = { flow: "page-links", email };
  const pages = await pollUntil(
    async () => {
      const list = await app.ghl.listFunnelPages(locationId, ctx);
      return list.length > 0 ? list : undefined;
    },
    { intervalMs: app.timing.pollMs, timeoutMs: app.timing.funnelTimeoutMs },
  );
  if (!pages) return [];
  const found = classifyPages(pages);
  const values = (await app.ghl.listCustomValues(locationId, ctx)) ?? [];
  const written: string[] = [];
  for (const slot of Object.keys(PAGE_LINK_LABELS) as Slot[]) {
    const id = found[slot];
    if (id === undefined) continue;
    const label = PAGE_LINK_LABELS[slot];
    const url = `${PREVIEW}${id}`;
    const existing = values.find((value) => value.name.toLowerCase() === label.toLowerCase());
    if (existing) {
      if ((existing.value ?? "") === url) continue;
      await app.ghl.updateCustomValue(locationId, existing.id, existing.name, url, ctx);
    } else {
      await app.ghl.createCustomValue(locationId, label, url, ctx);
    }
    written.push(label);
  }
  return written;
}
