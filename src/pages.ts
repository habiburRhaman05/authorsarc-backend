import { longDate } from "./lib/dates.ts";
import { escapeHtml } from "./lib/text.ts";

const CSS =
  "*{box-sizing:border-box}body{margin:0;background:#f3f8f8;color:#1b2333;font:16px/1.6 Inter,Segoe UI,Arial,sans-serif;-webkit-font-smoothing:antialiased}.top{background:#fff;border-bottom:1px solid #e2eaea}.top div{max-width:640px;margin:0 auto;padding:16px 20px;font:700 22px Playfair Display,Georgia,serif;color:#1f2a44;letter-spacing:.01em}.top span{color:#c9923b}.wrap{max-width:640px;margin:0 auto;padding:28px 20px 56px}h1{font:700 30px/1.2 Playfair Display,Georgia,serif;margin:6px 0 6px;color:#1f2a44}h2{font:700 13px/1.3 Inter,Arial,sans-serif;letter-spacing:.09em;text-transform:uppercase;color:#7a8794;margin:0 0 10px}.sub{margin:0 0 22px;color:#566274}.card{background:#fff;border:1px solid #e2eaea;border-radius:14px;padding:20px 22px;margin-bottom:16px;box-shadow:0 1px 2px rgba(31,42,68,.04)}.card p{margin:0 0 6px}.big{font:700 20px/1.3 Playfair Display,Georgia,serif;color:#1f2a44;margin:0 0 6px}.pill{display:inline-block;padding:4px 12px;border-radius:999px;font-size:13px;font-weight:600;letter-spacing:.02em}.p-trial{background:#fbf1de;color:#8a5d12}.p-active{background:#dff3e7;color:#1b6b3a}.p-cancelled{background:#fbe3df;color:#a2321f}.p-pending{background:#e8ecf0;color:#4a5668}.btn{display:inline-block;padding:13px 24px;border-radius:999px;text-decoration:none;font-weight:600;font-size:15px;margin:6px 10px 6px 0}.b-navy{background:#1f2a44;color:#fff}.b-red{background:#b8402b;color:#fff}.b-line{border:1px solid #b9c3cf;color:#1f2a44;background:#fff}.muted{font-size:14px;color:#6a7686}.foot{margin-top:28px;font-size:14px;color:#6a7686;text-align:center}.foot a,.card a.t{color:#1f2a44}.center{text-align:center}@media (max-width:520px){h1{font-size:26px}.btn{display:block;text-align:center;margin:10px 0} }";

interface PageOptions {
  supportEmail: string;
}

function layout(title: string, body: string, options: PageOptions): string {
  const support = escapeHtml(options.supportEmail);
  return (
    `<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content=noindex><title>${escapeHtml(title)}</title>` +
    `<link rel=preconnect href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&family=Playfair+Display:wght@700&display=swap" rel=stylesheet>` +
    `<style>${CSS}</style></head><body><div class=top><div>Authors<span>Arc</span></div></div><div class=wrap>${body}` +
    `<p class=foot>Questions? Reply to any AuthorsARC email or write to <a href="mailto:${support}">${support}</a>.</p></div></body></html>`
  );
}

export function invalidLinkPage(options: PageOptions & { mentionAccount?: boolean }): string {
  const hint = options.mentionAccount
    ? "Please use the link in your latest AuthorsARC email, or open My Account from it."
    : "Please use the link in your latest AuthorsARC email.";
  return layout(
    "Link not valid",
    `<div class="card center"><p class=big>This link is not valid</p><p class=muted>${hint} If it still does not work, reply to that email and we will help.</p></div>`,
    options,
  );
}

export interface AccountPageInput {
  name: string | null;
  billingStatus: string | null;
  trialEndAt: string | null;
  email: string;
  token: string;
  baseUrl: string;
}

export function accountPage(input: AccountPageInput, options: PageOptions): string {
  const status = input.billingStatus ?? "";
  const firstName = (input.name ?? "").split(" ")[0] || "there";
  const query = `e=${encodeURIComponent(input.email)}&t=${input.token}`;
  const base = input.baseUrl.replace(/\/$/, "");
  const live = status === "trial" || status === "active";

  let plan: string;
  if (status === "trial") {
    const until = input.trialEndAt ? longDate(input.trialEndAt) : "";
    plan =
      `<span class="pill p-trial">Free trial</span><p class=big style="margin-top:12px">Your trial runs until ${escapeHtml(until)}</p>` +
      `<p class=muted>Your subscription starts automatically after the trial. Cancel any time before then and you will not be charged.</p>`;
  } else if (status === "active") {
    plan =
      `<span class="pill p-active">Active</span><p class=big style="margin-top:12px">Your website is live</p>` +
      `<p class=muted>Your subscription is active. Thank you for being an AuthorsARC author.</p>`;
  } else if (status === "cancelled") {
    plan =
      `<span class="pill p-cancelled">Cancelled</span><p class=big style="margin-top:12px">Your website is switched off</p>` +
      `<p class=muted>You can bring it back at any time. Your details are kept for a while, so nothing needs to be typed again.</p>`;
  } else {
    plan =
      `<span class="pill p-pending">Not started</span><p class=big style="margin-top:12px">Your free trial has not started yet</p>` +
      `<p class=muted>Finish the card step to start your 14-day free trial.</p>`;
  }

  const website = live
    ? `<div class=card><h2>Your website</h2><p class=big>See your website</p><p>Log in at <a class=t href="https://login.authorsarc.com">login.authorsarc.com</a>, then open <b>Sites</b> &rarr; <b>Websites</b> &rarr; <b>Preview</b>.</p><p class=muted>Use the email and the temporary password from your &ldquo;website is ready&rdquo; email.</p></div>`
    : "";

  const manage =
    `<div class=card><h2>Manage</h2>` +
    (status === "cancelled"
      ? `<a class="btn b-navy" href="${base}/reactivate?e=${encodeURIComponent(input.email)}&t=${input.token}">Reactivate my website</a>`
      : "") +
    (live
      ? `<p class=muted>Need to update your card or change something on your site? Reply to any AuthorsARC email and we will do it for you.</p><a class="btn b-line" href="${base}/cancel?${query}">Cancel my subscription</a>`
      : "") +
    `</div>`;

  return layout(
    "My AuthorsARC account",
    `<h1>Hi ${escapeHtml(firstName)}</h1><p class=sub>This is your AuthorsARC account.</p><div class=card><h2>Your plan</h2>${plan}</div>${website}${manage}`,
    options,
  );
}

export function cancelConfirmPage(input: { email: string; token: string; baseUrl: string }, options: PageOptions): string {
  const base = input.baseUrl.replace(/\/$/, "");
  const e = encodeURIComponent(input.email);
  return layout(
    "Cancel my subscription",
    `<h1>Cancel your subscription?</h1><p class=sub>Please confirm. This is the last step.</p>` +
      `<div class=card><h2>What happens</h2><p>&bull; Your AuthorsARC website is switched off straight away.</p><p>&bull; Your subscription will not renew.</p><p>&bull; Your details are kept for a while, so you can come back and reactivate any time.</p></div>` +
      `<a class="btn b-red" href="${base}/cancel?e=${e}&t=${input.token}&c=1">Yes, cancel my subscription</a>` +
      `<a class="btn b-navy" href="${base}/account?e=${e}&t=${input.token}">No, keep my website</a>`,
    options,
  );
}

export function cancelledPage(input: { email: string; baseUrl: string }, options: PageOptions): string {
  const base = input.baseUrl.replace(/\/$/, "");
  return layout(
    "Subscription cancelled",
    `<div class="card center"><span class="pill p-cancelled">Cancelled</span><p class=big style="margin-top:12px">Your subscription is cancelled</p>` +
      `<p>Your website is now switched off and your subscription will not renew.</p><p class=muted>Changed your mind? You can bring everything back in one click.</p>` +
      `<a class="btn b-navy" href="${base}/reactivate?e=${encodeURIComponent(input.email)}">Reactivate my website</a></div>`,
    options,
  );
}

const SIMPLE_BODY_STYLE =
  "font:16px/1.5 Georgia,serif;max-width:480px;margin:60px auto;padding:0 20px;color:#191A22;text-align:center";

export function reactivateRedirectPage(checkoutUrl: string, email: string): string {
  const target = `${checkoutUrl}?email=${encodeURIComponent(email)}`;
  return (
    `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="1;url=${escapeHtml(target)}">` +
    `<body style="${SIMPLE_BODY_STYLE}"><h1 style="font-size:22px">Welcome back!</h1><p>Taking you to checkout to reactivate your AuthorsARC website...</p>` +
    `<p><a href="${escapeHtml(target)}">Click here if nothing happens</a></p></body>`
  );
}

export function nothingToReactivatePage(): string {
  return (
    `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="${SIMPLE_BODY_STYLE}"><h1 style="font-size:22px">No action needed</h1>` +
    `<p>We could not find a cancelled AuthorsARC account for that email, or it is already active. If this is a mistake, reply to any AuthorsARC email and we will sort it out.</p></body>`
  );
}

const simplePage = (title: string, text: string): string =>
  `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="${SIMPLE_BODY_STYLE}">` +
  `<h1 style="font-size:22px">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body>`;

export function connectedPage(): { status: number; html: string; noStore: boolean } {
  return { status: 200, noStore: true, html: simplePage("GHL app connected", "The AuthorsARC backend can now reach author sub-accounts. You can close this tab.") };
}

export function oauthErrorPage(reason: string): { status: number; html: string; noStore: boolean } {
  return { status: 400, noStore: true, html: simplePage("Could not connect the GHL app", reason) };
}
