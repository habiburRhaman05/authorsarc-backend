import type { Author } from "../../db/schema.ts";
import type { AppContext } from "../../context.ts";
import { setupTokenValid, findUser } from "../auth/auth.service.ts";
import { getAuthor } from "../authors/authors.repository.ts";
import { normEmail } from "../../shared/links.ts";

/** Steps of the site build, in order, with the wording shown to the author. */
const STEPS: Array<{ key: string; label: string }> = [
  { key: "record", label: "Payment confirmed" },
  { key: "locate-sub-account", label: "Creating your author account" },
  { key: "content", label: "Writing your website text" },
  { key: "write-values", label: "Adding your book to your site" },
  { key: "cover-3d", label: "Making your 3D book cover" },
  { key: "preview-link", label: "Preparing your website preview" },
  { key: "author-login", label: "Setting up your login" },
  { key: "tag-website-ready", label: "Finishing up" },
];

function isReady(author: Author): boolean {
  const done = author.buildState.done ?? [];
  if (done.includes("tag-website-ready")) return true;
  // Authors built before this backend existed have no step list.
  return author.status === "content_ready" && done.length === 0 && author.billingStatus !== "pending";
}

export type BuildStage = "unknown" | "waiting_payment" | "building" | "ready" | "error";

export interface BuildStatus {
  stage: BuildStage;
  percent: number;
  steps: Array<{ label: string; done: boolean }>;
  /** Only returned when the caller proves they own the email (signed token). */
  previewUrl?: string | undefined;
}

export async function buildStatus(
  app: AppContext,
  emailRaw: string,
  token: string | undefined,
  options: { sessionEmail?: string | undefined } = {},
): Promise<BuildStatus & { hasPassword?: boolean }> {
  const email = normEmail(emailRaw);
  const author = email === "" ? undefined : await getAuthor(app.db, email);
  const none = STEPS.map((step) => ({ label: step.label, done: false }));
  if (!author) return { stage: "unknown", percent: 0, steps: none };

  const owner = setupTokenValid(await findUser(app.db, email), token, app.now()) || options.sessionEmail === email;
  if (author.status === "pending_checkout") return { stage: "waiting_payment", percent: 0, steps: none };
  if (isReady(author)) {
    return {
      stage: "ready",
      percent: 100,
      steps: STEPS.map((step) => ({ label: step.label, done: true })),
      previewUrl: owner ? author.buildState.previewUrl : undefined,
    };
  }
  const done = new Set(author.buildState.done ?? []);
  const steps = STEPS.map((step, index) => ({ label: step.label, done: done.has(step.key) || index === 0 }));
  const percent = Math.min(95, Math.round((steps.filter((step) => step.done).length / steps.length) * 100));
  return { stage: author.status === "error" ? "error" : "building", percent, steps };
}
