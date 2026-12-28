import type { AppContext } from "../../context.ts";
import { authorOf } from "../authors/authors.lookup.ts";
import { updateAuthor, recordEvent } from "../authors/authors.repository.ts";
import { AppError } from "../../shared/errors.ts";

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

/** The author asks for a custom domain; connecting it to the GHL site is a manual step for the owner. */
export async function requestDomain(app: AppContext, email: string, raw: unknown) {
  await authorOf(app, email);
  const text = typeof raw === "string" ? raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") : "";
  if (text === "") {
    await updateAuthor(app.db, email, { customDomain: null, domainStatus: null });
    return { name: "", status: "" };
  }
  if (!DOMAIN.test(text)) throw new AppError(400, "Enter a domain like books.yourname.com");
  await updateAuthor(app.db, email, { customDomain: text, domainStatus: "requested" });
  await recordEvent(app.db, email, "domain_requested", { domain: text });
  return { name: text, status: "requested" };
}
