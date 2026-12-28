/**
 * Email HTML for the fan-club series (R05).
 *
 * The author writes in the dashboard editor; we turn that into HTML every email client shows the same way
 * (Gmail and Outlook drop <style>, flex, and most CSS) and fill in the author's own fields. The result goes
 * into a GHL custom value that the "AA Email NN" template places inside its frame.
 *
 * Nothing the author types is trusted: the cleaner rebuilds every tag from an allowlist, so scripts, iframes,
 * event handlers, images from unknown places and stray merge tags never reach the email.
 */

/** Fields the author can insert. Fan fields stay GHL merge tags (GHL fills them per fan); author fields we fill on save. */
export const FAN_FIELDS: Record<string, string> = {
  first_name: "{{contact.first_name}}",
  last_name: "{{contact.last_name}}",
  full_name: "{{contact.name}}",
  email: "{{contact.email}}",
};
export const AUTHOR_FIELDS = ["author_name", "book_title", "buy_link", "website"] as const;
export type AuthorField = (typeof AUTHOR_FIELDS)[number];
export type AuthorFieldValues = Record<AuthorField, string>;

export const EMAIL_FONTS: Record<string, string> = {
  arial: "Arial,Helvetica,sans-serif",
  georgia: "Georgia,'Times New Roman',serif",
  verdana: "Verdana,Geneva,sans-serif",
  times: "'Times New Roman',Times,serif",
  trebuchet: "'Trebuchet MS',Helvetica,sans-serif",
};
const FONT_SIZES = [12, 14, 16, 18, 20, 24, 28];
const BRAND = "#e8735a";
const INK = "#2b2b2b";

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] ?? ch);
const escapeAttr = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
const decodeEntities = (text: string) =>
  text.replace(/&(amp|lt|gt|quot|#39|#x27|nbsp);/g, (_m, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'", nbsp: " " })[name] ?? "");

/** Only http(s) and mailto links, or one of our own fields ({buy_link}, {website}). */
export function safeHref(raw: string): string | undefined {
  const href = decodeEntities(raw).trim();
  if (/^\{(buy_link|website)\}$/.test(href)) return href;
  if (/^mailto:[^\s<>"]+$/i.test(href)) return href;
  try {
    const url = new URL(href);
    if (url.protocol === "http:" || url.protocol === "https:") return url.toString();
  } catch {
    /* not a URL */
  }
  return undefined;
}

function cleanColor(value: string): string | undefined {
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/.test(v)) return v;
  const rgb = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(v);
  if (rgb) return "#" + rgb.slice(1, 4).map((n) => Math.min(255, Number(n)).toString(16).padStart(2, "0")).join("");
  return undefined;
}
function cleanFont(value: string): string | undefined {
  const v = value.toLowerCase();
  const key = Object.keys(EMAIL_FONTS).find((name) => v.includes(name === "times" ? "times" : name));
  return key ? EMAIL_FONTS[key] : undefined;
}
function cleanSize(value: string): number | undefined {
  const px = /^(\d{1,2})(px)?$/.exec(value.trim());
  if (!px) return undefined;
  const n = Number(px[1]);
  return FONT_SIZES.reduce((best, size) => (Math.abs(size - n) < Math.abs(best - n) ? size : best), 16);
}
/** <font size="1".."7"> from the browser editor, in px. */
const FONT_TAG_SIZES: Record<string, number> = { "1": 12, "2": 14, "3": 16, "4": 18, "5": 24, "6": 28, "7": 28 };

interface InlineStyle {
  color?: string | undefined;
  font?: string | undefined;
  size?: number | undefined;
  align?: "left" | "center" | "right" | undefined;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}
function parseStyle(style: string): InlineStyle {
  const out: InlineStyle = {};
  for (const part of style.split(";")) {
    const index = part.indexOf(":");
    if (index < 0) continue;
    const name = part.slice(0, index).trim().toLowerCase();
    const value = part.slice(index + 1).trim();
    if (name === "color") out.color = cleanColor(value);
    else if (name === "font-family") out.font = cleanFont(value);
    else if (name === "font-size") out.size = cleanSize(value);
    else if (name === "text-align" && /^(left|center|right)$/i.test(value)) out.align = value.toLowerCase() as InlineStyle["align"];
    else if (name === "font-weight" && /^(bold|[6-9]00)$/i.test(value)) out.bold = true;
    else if (name === "font-style" && /^italic$/i.test(value)) out.italic = true;
    else if (name === "text-decoration" && /underline/i.test(value)) out.underline = true;
  }
  return out;
}
function styleText(style: InlineStyle): string {
  const parts: string[] = [];
  if (style.color) parts.push(`color:${style.color}`);
  if (style.font) parts.push(`font-family:${style.font}`);
  if (style.size) parts.push(`font-size:${style.size}px;line-height:${Math.round(style.size * 1.5)}px`);
  return parts.join(";");
}

function attributesOf(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  const pattern = /([a-zA-Z-:]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  for (let match = pattern.exec(raw); match; match = pattern.exec(raw)) {
    map.set(match[1]!.toLowerCase(), match[3] ?? match[4] ?? match[5] ?? "");
  }
  return map;
}

/** Block tags become a paragraph, list or heading; inline tags keep their meaning; everything else is dropped (its text kept). */
const BLOCKS = new Set(["p", "div", "h1", "h2", "h3", "h4", "blockquote", "ul", "ol", "li"]);
const INLINE = new Set(["b", "strong", "i", "em", "u", "a", "span", "font", "br"]);
/** Tags whose whole content is dropped, not only the tag. */
const DROP_WITH_CONTENT = new Set(["script", "style", "iframe", "object", "embed", "head", "title", "noscript", "svg", "math", "template", "textarea", "select"]);

/**
 * Cleans the editor's HTML into a small, safe set of tags with email-safe inline styles.
 * Output tags: p, h2, h3, ul, ol, li, strong, em, u, a, span, br, plus <a data-button> for buttons
 * (turned into table buttons by toEmailHtml).
 */
export function cleanEmailHtml(input: string): string {
  const source = input.replace(/<!--[\s\S]*?-->/g, "").slice(0, 100_000);
  const tokens = source.split(/(<[^>]*>)/);
  const out: string[] = [];
  const stack: string[] = []; // closing tags to write, one per open allowed tag
  let dropDepth = 0;
  let dropTag = "";

  for (const token of tokens) {
    if (token === "") continue;
    const tag = /^<\s*(\/?)\s*([a-zA-Z0-9]+)([^>]*)>$/.exec(token);
    if (!tag) {
      if (token.startsWith("<")) continue; // malformed tag-like text: drop
      if (dropDepth > 0) continue;
      // Text: keep entities the browser produced, escape anything raw.
      out.push(escapeHtml(decodeEntities(token)));
      continue;
    }
    const closing = tag[1] === "/";
    const name = tag[2]!.toLowerCase();
    const attrs = attributesOf(tag[3] ?? "");

    if (DROP_WITH_CONTENT.has(name)) {
      if (!closing && !/\/\s*$/.test(tag[3] ?? "")) {
        if (dropDepth === 0) dropTag = name;
        if (name === dropTag) dropDepth++;
      } else if (closing && name === dropTag && dropDepth > 0) dropDepth--;
      continue;
    }
    if (dropDepth > 0) continue;

    if (name === "br") {
      out.push("<br>");
      continue;
    }
    if (!BLOCKS.has(name) && !INLINE.has(name)) continue;

    if (closing) {
      // Close the most recent open tag with this source name (and anything opened after it).
      const index = stack.map((entry) => entry.split("|")[0]).lastIndexOf(name);
      if (index < 0) continue;
      while (stack.length > index) out.push(stack.pop()!.split("|")[1]!);
      continue;
    }

    const style = parseStyle(attrs.get("style") ?? "");
    const alignAttr = (attrs.get("align") ?? "").toLowerCase();
    if (!style.align && /^(left|center|right)$/.test(alignAttr)) style.align = alignAttr as InlineStyle["align"];
    if (name === "font") {
      if (attrs.has("color")) style.color = cleanColor(attrs.get("color")!);
      if (attrs.has("face")) style.font = cleanFont(attrs.get("face")!);
      if (attrs.has("size")) style.size = FONT_TAG_SIZES[attrs.get("size")!];
    }

    let open = "";
    let close = "";
    if (name === "p" || name === "div" || name === "blockquote") {
      open = `<p${style.align ? ` data-align="${style.align}"` : ""}${styleText(style) ? ` style="${styleText(style)}"` : ""}>`;
      close = "</p>";
    } else if (name === "h1" || name === "h2") {
      open = `<h2${style.align ? ` data-align="${style.align}"` : ""}>`;
      close = "</h2>";
    } else if (name === "h3" || name === "h4") {
      open = `<h3${style.align ? ` data-align="${style.align}"` : ""}>`;
      close = "</h3>";
    } else if (name === "ul" || name === "ol" || name === "li") {
      open = `<${name}>`;
      close = `</${name}>`;
    } else if (name === "b" || name === "strong") {
      open = "<strong>";
      close = "</strong>";
    } else if (name === "i" || name === "em") {
      open = "<em>";
      close = "</em>";
    } else if (name === "u") {
      open = "<u>";
      close = "</u>";
    } else if (name === "a") {
      const href = safeHref(attrs.get("href") ?? "");
      if (href) {
        open = `<a href="${escapeAttr(href)}"${/(^|\s)data-button(\s|=|$)/i.test(tag[3] ?? "") ? " data-button" : ""}>`;
        close = "</a>";
      }
    } else {
      // span / font: only the styles we allow
      const wrap: string[] = [];
      const ends: string[] = [];
      if (style.bold) (wrap.push("<strong>"), ends.unshift("</strong>"));
      if (style.italic) (wrap.push("<em>"), ends.unshift("</em>"));
      if (style.underline) (wrap.push("<u>"), ends.unshift("</u>"));
      if (styleText(style)) (wrap.push(`<span style="${styleText(style)}">`), ends.unshift("</span>"));
      open = wrap.join("");
      close = ends.join("");
    }
    out.push(open);
    stack.push(`${name}|${close}`);
  }
  while (stack.length > 0) out.push(stack.pop()!.split("|")[1]!);
  return out.join("").replace(/<p>\s*<\/p>/g, "").trim();
}

/** Removes merge tags the author typed by hand ({{...}}): only the fields from our picker are allowed. */
const stripMergeTags = (text: string) => text.replace(/\{\{[^}]*\}\}/g, "");

/** Fills in our fields: fan fields become GHL merge tags, author fields their current value. Unknown {words} stay as typed. */
export function fillFields(text: string, values: AuthorFieldValues, escape: (s: string) => string): string {
  return text.replace(/\{([a-z_]+)\}/g, (match, field: string) => {
    if (FAN_FIELDS[field]) return FAN_FIELDS[field]!;
    if ((AUTHOR_FIELDS as readonly string[]).includes(field)) return escape(values[field as AuthorField] ?? "");
    return match;
  });
}

const P_STYLE = `margin:0 0 16px;`;
const blockAlign = (inner: string, align: string) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="${align}" style="text-align:${align};">${inner}</td></tr></table>`;

function buttonHtml(href: string, label: string): string {
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:8px auto 20px;"><tr>` +
    `<td bgcolor="${BRAND}" style="background-color:${BRAND};border-radius:6px;">` +
    `<a href="${href}" style="display:inline-block;padding:12px 22px;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;">${label}</a>` +
    `</td></tr></table>`
  );
}

/**
 * Cleaned editor HTML (with {fields}) -> the email body stored in GHL: fields filled in, email-safe styles inline,
 * aligned blocks and buttons as tables (GHL's layout ignores text-align on a <p>; Outlook needs table buttons).
 */
export function toEmailHtml(body: string, values: AuthorFieldValues): string {
  let html = cleanEmailHtml(stripMergeTags(body));
  // A button sharing a paragraph with text gets a paragraph of its own (a table can't sit inside <p>).
  // Only when the text before it closes all its tags; otherwise it stays an inline link.
  const balanced = (part: string) => ["strong", "em", "u", "span", "a"].every((t) => (part.match(new RegExp(`<${t}[ >]`, "g")) ?? []).length === (part.match(new RegExp(`</${t}>`, "g")) ?? []).length);
  for (let i = 0; i < 20; i++) {
    const next = html.replace(/<p([^>]*)>((?:(?!<\/p>)[\s\S])*?)(<a href="[^"]*" data-button>[\s\S]*?<\/a>)((?:(?!<\/p>)[\s\S])*?)<\/p>/g, (m, attrs: string, before: string, btn: string, after: string) => {
      if (!before.trim() && !after.trim()) return m; // already on its own line
      return balanced(before) && balanced(after) ? `<p${attrs}>${before}</p><p>${btn}</p><p${attrs}>${after}</p>` : m.replace(" data-button>", " data-inline-button>");
    },
    );
    if (next === html) break;
    html = next;
  }
  html = html.replace(/<p[^>]*>\s*<\/p>/g, "").replace(/ data-inline-button>/g, ">");
  // Links and buttons: an author field as the link target is filled in (and checked) here.
  html = html.replace(/<a href="([^"]*)"( data-button)?>([\s\S]*?)<\/a>/g, (_m, rawHref: string, button: string | undefined, label: string) => {
    const filled = fillFields(decodeEntities(rawHref), values, (s) => s);
    const href = safeHref(filled);
    if (!href || /^\{/.test(href)) return label; // no usable link: keep the text only
    const safe = escapeAttr(href);
    return button ? buttonHtml(safe, label) : `<a href="${safe}" style="color:${BRAND};text-decoration:underline;">${label}</a>`;
  });
  // A button on its own line: the table replaces the paragraph (a table inside <p> is invalid HTML).
  html = html.replace(/<p>\s*(<table role="presentation" cellpadding="0"[\s\S]*?<\/table>)\s*<\/p>/g, "$1");
  html = fillFields(html, values, escapeHtml);
  html = html
    .replace(/<p data-align="(left|center|right)"( style="[^"]*")?>([\s\S]*?)<\/p>/g, (_m, align: string, style = "", inner: string) =>
      blockAlign(`<p style="${P_STYLE}${style ? style.slice(8, -1) : ""}">${inner}</p>`, align),
    )
    .replace(/<h([23]) data-align="(left|center|right)">([\s\S]*?)<\/h\1>/g, (_m, level: string, align: string, inner: string) =>
      blockAlign(`<h${level}>${inner}</h${level}>`, align),
    )
    .replace(/<p style="([^"]*)">/g, (_m, style: string) => (style.startsWith(P_STYLE) ? `<p style="${style}">` : `<p style="${P_STYLE}${style}">`))
    .replace(/<p>/g, `<p style="${P_STYLE}">`)
    .replace(/<h2>/g, `<h2 style="margin:0 0 14px;font-family:Georgia,'Times New Roman',serif;font-size:24px;line-height:30px;color:${INK};">`)
    .replace(/<h3>/g, `<h3 style="margin:0 0 12px;font-family:Georgia,'Times New Roman',serif;font-size:20px;line-height:26px;color:${INK};">`)
    .replace(/<ul>/g, `<ul style="margin:0 0 16px;padding-left:22px;">`)
    .replace(/<ol>/g, `<ol style="margin:0 0 16px;padding-left:22px;">`)
    .replace(/<li>/g, `<li style="margin:0 0 6px;">`);
  return html;
}

/** Subject line: plain text, our fields filled in, at most 150 characters. */
export function toEmailSubject(subject: string, values: AuthorFieldValues): string {
  const plain = decodeEntities(stripMergeTags(subject.replace(/<[^>]*>/g, ""))).replace(/\s+/g, " ").trim();
  return fillFields(plain, values, (s) => s).slice(0, 150);
}

/**
 * The same frame as the GHL "AA Email NN" template (R05-email-content.md), for the dashboard preview and test emails.
 * `first name` is shown as a sample, because only GHL knows each fan's name.
 */
export function framedEmail(subjectHtml: string, bodyHtml: string, authorName: string, sample = true): string {
  const fill = (html: string) => (sample ? html.replace(/\{\{contact\.first_name\}\}/g, "Sarah").replace(/\{\{contact\.last_name\}\}/g, "Reader").replace(/\{\{contact\.name\}\}/g, "Sarah Reader").replace(/\{\{contact\.email\}\}/g, "sarah@example.com") : html);
  const name = escapeHtml(authorName || "Your author");
  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${fill(escapeHtml(subjectHtml))}</title></head>` +
    `<body style="margin:0;padding:0;background-color:#f6f1ea;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f6f1ea" style="background-color:#f6f1ea;"><tr><td align="center" style="padding:24px 12px;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:600px;width:100%;background-color:#ffffff;border-radius:8px;">` +
    `<tr><td align="center" style="padding:28px 28px 4px;font-family:Georgia,'Times New Roman',serif;font-size:24px;line-height:30px;color:${INK};">${name}</td></tr>` +
    `<tr><td style="padding:0 28px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="16" style="border-bottom:2px solid ${BRAND};font-size:0;line-height:0;">&nbsp;</td></tr></table></td></tr>` +
    `<tr><td style="padding:24px 28px 0;font-family:Georgia,'Times New Roman',serif;font-size:26px;line-height:34px;font-weight:bold;color:${INK};">${fill(escapeHtml(subjectHtml))}</td></tr>` +
    `<tr><td style="padding:16px 28px 8px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:26px;color:${INK};">${fill(bodyHtml)}</td></tr>` +
    `<tr><td style="padding:8px 28px 28px;font-family:Georgia,'Times New Roman',serif;font-size:17px;line-height:26px;color:${INK};">Happy reading,<br>${name}</td></tr>` +
    `<tr><td align="center" style="padding:16px 28px 24px;border-top:1px solid #eeeeee;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#888888;">You're getting this because you joined ${name}'s fan club.<br><u>Unsubscribe</u></td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}
