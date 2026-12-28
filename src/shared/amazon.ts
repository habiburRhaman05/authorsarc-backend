/** Amazon affiliate links: every link to Amazon carries our tag, wherever the author typed it. */
export const DEFAULT_AFFILIATE_TAG = "authorsarc-20";

/** Real Amazon store domains only (so amazon.com.evil.com is not Amazon). */
const AMAZON_HOST = /(^|\.)amazon\.(com|ca|com\.mx|com\.br|co\.uk|de|fr|it|es|nl|se|pl|ie|in|co\.jp|com\.au|sg|ae|sa|com\.tr|eg|com\.be)$/i;
const SHORT_HOST = /^(amzn\.(to|eu|asia|com)|a\.co)$/i;

const parse = (url: string): URL | undefined => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export const isAmazonUrl = (url: string): boolean => {
  const host = parse(url)?.hostname ?? "";
  return AMAZON_HOST.test(host) || SHORT_HOST.test(host);
};

/** Adds (or replaces) the affiliate tag on an amazon.* link. Anything else, including short links, is returned as it was. */
export function tagAmazonUrl(url: string, tag: string = DEFAULT_AFFILIATE_TAG): string {
  const parsed = parse(url.trim());
  if (!parsed || !AMAZON_HOST.test(parsed.hostname)) return url;
  parsed.protocol = "https:";
  parsed.searchParams.set("tag", tag);
  return parsed.toString();
}

const searchLink = (term: string, tag: string): string => `https://www.amazon.com/s?k=${encodeURIComponent(term)}&tag=${tag}`;

type Fetch = (url: string, init: { method: string; redirect: "manual"; signal: AbortSignal }) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

/**
 * The link to store and show for a book:
 *  - amazon.* link: tagged
 *  - short link (amzn.to, amzn.eu, a.co): followed (only to Amazon hosts) to the real page, then tagged;
 *    if that fails, an Amazon search for the ISBN or title, tagged
 *  - anything else (or empty): unchanged
 */
export async function affiliateLink(
  url: string,
  book: { title?: string | null | undefined; isbn?: string | null | undefined },
  tag: string = DEFAULT_AFFILIATE_TAG,
  fetchImpl: Fetch = (target, init) => fetch(target, init),
): Promise<string> {
  const start = url.trim();
  const first = parse(start);
  if (!first) return start;
  if (AMAZON_HOST.test(first.hostname)) return tagAmazonUrl(start, tag);
  if (!SHORT_HOST.test(first.hostname)) return start;

  let current = first;
  for (let hop = 0; hop < 4; hop += 1) {
    try {
      const res = await fetchImpl(current.toString(), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(5000) });
      const location = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !location) break;
      const next = parse(new URL(location, current).toString());
      if (!next) break;
      if (AMAZON_HOST.test(next.hostname)) return tagAmazonUrl(next.toString(), tag);
      if (!SHORT_HOST.test(next.hostname)) break; // never follow redirects to other sites
      current = next;
    } catch {
      break;
    }
  }
  const term = (book.isbn ?? "").replace(/[\s-]/g, "") || (book.title ?? "").trim();
  return term !== "" ? searchLink(term, tag) : start;
}
