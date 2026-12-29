import type { AppContext } from "../../context.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";
import { str } from "../../shared/http/request.ts";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** What the sign-up form can use. Anything else in a saved link stays with us. */
const PARTS = ["title", "author", "stage", "style", "subtitle", "cover", "back", "photo", "logo", "amazon", "instagram", "x", "facebook", "tiktok", "youtube", "goodreads", "blurb", "bio"];

/** The parts of a saved Sneak Peek link (…/my-book?title=…&author=…), or undefined when the text is something else. */
function demoParts(link: string): string | undefined {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return undefined;
  }
  if (url.pathname.replace(/\/$/, "") !== "/my-book" || !url.searchParams.get("title")?.trim()) return undefined;
  const parts = new URLSearchParams();
  for (const key of PARTS) {
    const value = url.searchParams.get(key)?.trim();
    if (value) parts.set(key, value);
  }
  return parts.toString();
}

/** The Sneak Peek saves the link of a demo on the visitor's GHL contact. Finds it by the email they gave there. */
export async function findDemo(app: AppContext, rawEmail: unknown): Promise<string> {
  const email = str(rawEmail).trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 200) throw new AppError(400, "Please enter a valid email address.");
  let values: string[];
  try {
    values = await app.ghl.contactFieldValues(email, { flow: "find-demo", email });
  } catch (error) {
    app.log.error({ message: errorMessage(error) }, "demo lookup failed");
    throw new AppError(503, "We could not look up your demo right now. Please paste its link instead.");
  }
  for (const value of values) {
    const demo = demoParts(value);
    if (demo) return demo;
  }
  throw new AppError(404, "We found no demo saved with that email. Try the email you used in the demo, or paste the link of your demo.");
}
