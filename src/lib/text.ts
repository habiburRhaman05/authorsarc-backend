/** Take the first usable string out of a form value that may be a string, an array or a file object. */
export function firstOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.length > 0 ? firstOf(value[0]) : "";
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record["url"] === "string") return record["url"];
    for (const inner of Object.values(record)) {
      const found = firstOf(inner);
      if (found !== "") return found;
    }
  }
  return "";
}

export const clean = (value: unknown): string => firstOf(value).trim();

export function splitName(fullName: string): { first: string; last: string } {
  const parts = fullName.trim().split(" ");
  const first = parts[0] ?? "";
  return { first, last: parts[1] || first };
}

const ASIN_MARKERS = ["/dp/", "/gp/product/", "/ASIN/", "/product/"] as const;

/** Pulls a 10-character Amazon ASIN out of a product URL, or "" when there isn't one. */
export function extractAsin(amazonUrl: string): string {
  for (const marker of ASIN_MARKERS) {
    const pieces = amazonUrl.split(marker);
    if (pieces.length > 1) {
      const tail = pieces[pieces.length - 1] ?? "";
      const asin = (tail.split("?")[0] ?? "").split("#")[0]?.split("/")[0] ?? "";
      return asin.length === 10 ? asin : "";
    }
  }
  return "";
}

/** Affiliate link: direct product page when the ASIN is known, otherwise an Amazon search. */
export function amazonAffiliateLink(asin: string, isbn: string, title: string): string {
  const hasAsin = asin.length === 10;
  const target = hasAsin ? asin : encodeURIComponent(isbn !== "" ? isbn : title);
  return `https://www.amazon.com/${hasAsin ? "dp/" : "s?k="}${target}${hasAsin ? "?" : "&"}tag=authorsarc-20`;
}

/** The AI step returns seven parts separated by "|||". Index is 1-based like Make's get(split()). */
export function aiPart(aiText: string | null | undefined, index: number): string {
  if (!aiText) return "";
  return (aiText.split("|||")[index - 1] ?? "").trim();
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
