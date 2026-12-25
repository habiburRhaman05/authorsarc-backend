import { asc, eq } from "drizzle-orm";
import type { AppContext } from "../context.ts";
import { findAuthorByLocation } from "../db/authors.ts";
import { books, reviews } from "../db/schema.ts";
import { tagAmazonUrl } from "../lib/amazon.ts";
import { accessOf, tierOf } from "./access.ts";
import { todayIn } from "../lib/dates.ts";

/** Public fields of an author's books, for the /books page embed on their GHL site. */
export async function publicBooks(app: AppContext, locationId: string) {
  if (!/^[A-Za-z0-9]{8,40}$/.test(locationId)) return undefined;
  const author = await findAuthorByLocation(app.db, locationId);
  if (!author || author.cancelledAt) return undefined;
  const rows = await app.db.select().from(books).where(eq(books.authorEmail, author.email)).orderBy(asc(books.sortOrder), asc(books.id));
  return {
    author: author.name ?? "",
    books: rows.map((row) => ({
      title: row.title,
      subtitle: row.subtitle ?? "",
      description: row.description ?? "",
      shortDescription: row.shortDescription ?? "",
      coverUrl: row.coverUrl ?? "",
      backCoverUrl: row.backCoverUrl ?? "",
      // Older rows may lack the tag: the Buy button always carries it.
      amazonUrl: row.amazonUrl ? tagAmazonUrl(row.amazonUrl, app.config.AFFILIATE_TAG) : "",
      genre: row.genre ?? "",
      status: row.status,
      releaseDate: row.releaseDate ?? "",
      featured: row.featured,
    })),
  };
}

/** Public reviews of an author's books, for the praise sections of their GHL site. */
export async function publicReviews(app: AppContext, locationId: string) {
  if (!/^[A-Za-z0-9]{8,40}$/.test(locationId)) return undefined;
  const author = await findAuthorByLocation(app.db, locationId);
  if (!author || author.cancelledAt) return undefined;
  // Reviews are a Momentum feature: on a Foundation plan the site's reviews section stays hidden (empty list).
  if (tierOf(author) !== "momentum") return { reviews: [] };
  const rows = await app.db.select().from(reviews).where(eq(reviews.authorEmail, author.email)).orderBy(asc(reviews.sortOrder), asc(reviews.id));
  return { reviews: rows.map((row) => ({ quote: row.quote, name: row.name, source: row.source ?? "", rating: row.rating ?? 0 })) };
}

/**
 * Whether an author's website may be shown. Every page of the site asks this when it loads: a cancelled or
 * trial-ended author gets a blocker instead of their content. Unknown sub-accounts (our own template/demo site) stay on.
 */
export async function siteStatus(app: AppContext, locationId: string): Promise<{ active: boolean; reason: string | null; reviews: boolean }> {
  // Unknown sub-accounts (our template / showcase sites) show everything.
  if (!/^[A-Za-z0-9]{8,40}$/.test(locationId)) return { active: true, reason: null, reviews: true };
  const author = await findAuthorByLocation(app.db, locationId);
  if (!author) return { active: true, reason: null, reviews: true };
  const access = accessOf(author, todayIn(app.config.TIMEZONE, app.now()));
  // reviews: false makes the site hide its Reviews menu links (Momentum feature).
  return { active: !access.locked, reason: access.reason, reviews: tierOf(author) === "momentum" };
}

/**
 * Drop-in script for a GHL "Custom JS/HTML" element:
 *   <div id="arc-books"></div>
 *   <script src="https://server.authorsarc.com/embed/books.js" data-location="{{location.id}}"></script>
 * Optional: data-accent="#B4623F" data-columns="3" data-target="arc-books" data-limit="0".
 * Renders every book (any number) as a responsive grid; inherits the page's fonts.
 */
export function booksEmbedScript(apiBase: string): string {
  const base = JSON.stringify(apiBase.replace(/\/$/, ""));
  return `(function(){
var s=document.currentScript;if(!s)return;var d=s.dataset||{};var loc=(d.location||"").trim();
var target=d.target&&document.getElementById(d.target)||document.getElementById("arc-books");
if(!target){target=document.createElement("div");s.parentNode.insertBefore(target,s);}
var accent=d.accent||"#B4623F",cols=Math.max(1,Math.min(5,parseInt(d.columns||"3",10)||3)),limit=parseInt(d.limit||"0",10)||0;
var esc=function(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;","'":"&#39;"}[c];});};
var safeUrl=function(u){return /^https:\\/\\//i.test(u||"")?u:"";};
var css=".arcb{display:grid;gap:32px;grid-template-columns:repeat(var(--arc-cols),minmax(0,1fr))}@media(max-width:900px){.arcb{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:560px){.arcb{grid-template-columns:1fr}}.arcb-card{display:flex;flex-direction:column;gap:12px}.arcb-cover{aspect-ratio:2/3;width:100%;object-fit:cover;border-radius:6px;box-shadow:0 18px 40px -18px rgba(0,0,0,.45);background:#eee}.arcb-t{font-size:1.25em;font-weight:700;line-height:1.2;margin:0}.arcb-st{opacity:.75;margin:0}.arcb-g{font-size:.75em;letter-spacing:.12em;text-transform:uppercase;color:var(--arc-accent);margin:0}.arcb-d{opacity:.85;font-size:.95em;line-height:1.55;margin:0;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}.arcb-btn{align-self:flex-start;margin-top:auto;padding:10px 18px;border-radius:999px;background:var(--arc-accent);color:#fff!important;text-decoration:none;font-weight:600;font-size:.9em}.arcb-soon{align-self:flex-start;font-size:.8em;font-weight:600;padding:4px 10px;border-radius:999px;border:1px solid var(--arc-accent);color:var(--arc-accent)}.arcb-cv{position:relative}.arcb-cv .arcb-back{position:absolute;inset:0;height:100%;opacity:0;transition:opacity .3s}.arcb-cv:hover .arcb-back{opacity:1}.arcb-empty{opacity:.7;text-align:center;padding:24px}";
if(!document.getElementById("arcb-css")){var st=document.createElement("style");st.id="arcb-css";st.textContent=css;document.head.appendChild(st);}
if(!/^[A-Za-z0-9]{8,40}$/.test(loc)){target.innerHTML='<p class="arcb-empty">Books are not set up yet.</p>';return;}
target.innerHTML='<p class="arcb-empty">Loading books…</p>';
fetch(${base}+"/api/public/books/"+encodeURIComponent(loc)).then(function(r){return r.ok?r.json():{books:[]};}).then(function(data){
var list=(data.books||[]);if(limit>0)list=list.slice(0,limit);
if(!list.length){target.innerHTML='<p class="arcb-empty">New books coming soon.</p>';return;}
target.innerHTML='<div class="arcb" style="--arc-cols:'+cols+';--arc-accent:'+esc(accent)+'">'+list.map(function(b){
var cover=safeUrl(b.coverUrl),back=safeUrl(b.backCoverUrl),buy=safeUrl(b.amazonUrl),soon=b.status&&b.status!=="published";
return '<article class="arcb-card">'+(cover?'<div class="arcb-cv"><img class="arcb-cover" loading="lazy" src="'+esc(cover)+'" alt="'+esc(b.title)+' cover">'+(back?'<img class="arcb-cover arcb-back" loading="lazy" src="'+esc(back)+'" alt="'+esc(b.title)+' back cover">':'')+'</div>':'')+
(b.genre?'<p class="arcb-g">'+esc(b.genre)+'</p>':'')+'<h3 class="arcb-t">'+esc(b.title)+'</h3>'+(b.subtitle?'<p class="arcb-st">'+esc(b.subtitle)+'</p>':'')+
((b.shortDescription||b.description)?'<p class="arcb-d">'+esc(b.shortDescription||b.description)+'</p>':'')+
(soon?'<span class="arcb-soon">'+(b.releaseDate?'Coming '+esc(b.releaseDate):'Coming soon')+'</span>':'')+
(buy?'<a class="arcb-btn" href="'+esc(buy)+'" target="_blank" rel="noopener">'+(soon?'Pre-order':'Buy on Amazon')+'</a>':'')+'</article>';}).join("")+'</div>';
}).catch(function(){target.innerHTML='<p class="arcb-empty">Books could not be loaded right now.</p>';});
})();`;
}
