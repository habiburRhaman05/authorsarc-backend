import { promises as dns } from "node:dns";
import { JOBS, type AppContext } from "../../context.ts";
import type { Author } from "../../db/schema.ts";
import { recordEvent, updateAuthor } from "../authors/authors.repository.ts";

/** The records authors are told to add (same values as the dashboard's DNS popup). */
export const GHL_A_RECORD = "162.159.140.166";
export const GHL_CNAME = "sites.ludicrous.cloud";

const CHECK_EVERY_MS = 10 * 60 * 1000;
const lastCheck = new Map<string, number>();

async function pointsToGhl(host: string): Promise<boolean> {
  const [a, cname] = await Promise.all([
    dns.resolve4(host).catch(() => [] as string[]),
    dns.resolveCname(host).catch(() => [] as string[]),
  ]);
  return a.includes(GHL_A_RECORD) || cname.some((name) => name.replace(/\.$/, "").toLowerCase() === GHL_CNAME);
}

async function siteLoads(app: AppContext, host: string): Promise<boolean> {
  try {
    const response = await app.fetch(`https://${host}/`, { redirect: "follow", signal: AbortSignal.timeout(8000) });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}

/**
 * requested -> dns_ready (records point at GHL) -> connected (site answers over HTTPS).
 * Checked when the dashboard loads, at most every 10 minutes per domain. Never throws.
 */
export async function refreshDomainStatus(app: AppContext, author: Author): Promise<string> {
  const domain = author.customDomain;
  const status = author.domainStatus ?? "";
  if (!domain || status === "connected") return status;
  const now = app.now().getTime();
  if (now - (lastCheck.get(domain) ?? 0) < CHECK_EVERY_MS) return status;
  lastCheck.set(domain, now);
  try {
    const hosts = domain.split(".").length === 2 ? [domain, `www.${domain}`] : [domain];
    const dnsOk = (await Promise.all(hosts.map(pointsToGhl))).some(Boolean);
    let next = dnsOk ? "dns_ready" : "requested";
    if (dnsOk && (await siteLoads(app, domain))) next = "connected";
    if (next !== status) {
      await updateAuthor(app.db, author.email, { domainStatus: next });
      await recordEvent(app.db, author.email, "domain_status", { domain, from: status, to: next });
      // The series emails link to the site: use the custom domain once it works.
      if (next === "connected") await app.queue.enqueue(JOBS.emailSync, { email: author.email, rerender: true });
    }
    return next;
  } catch (error) {
    app.log.warn({ domain, message: String(error) }, "domain check failed");
    return status;
  }
}
