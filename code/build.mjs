// Builds the site into code/_site/.
//
// The repository is an Obsidian vault. What is written lives at the top:
//   about.md     the home page (/), shown beside the photo
//   writing.md   the writing page (/writing.html)
//   notes/       each note becomes /notes/<slug>.html, and /notes/ lists them
// Everything else lives in code/: this script, the page template, and site/,
// which is copied to the site as is (stylesheet, fonts, images, contact page).
//
// Obsidian syntax handled: [[wikilinks]], [[note|alias]], [[note#heading]],
// ![[image.png]] embeds, %%comments%%, ==highlights==, footnotes, callouts
// (> [!type] title), with "-" or "+" making a callout a dropdown.
//
// A dropdown with nothing inside and a [[link]] in its title is filled with the
// linked note, e.g. the reading list's "> [!book]- *[[Hollow]]* by Brian Catling".
// Notes shown this way are left off the /notes/ list (their own page still exists).
//
// Note properties (YAML at the top of a note), all optional:
//   title: shown title (defaults to the file name)
//   date: 2026-12-14 (defaults to the last time the file was committed)
//   description: one line for search engines
//   pinned: true    listed first on the notes page
//   draft: true     not published

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import MarkdownIt from "markdown-it";
import footnote from "markdown-it-footnote";
import mark from "markdown-it-mark";
import YAML from "yaml";

const CODE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(CODE, "..");
const SITE = path.join(CODE, "site");
const OUT = path.join(CODE, "_site");
const NOTES = path.join(ROOT, "notes");

const template = fs.readFileSync(path.join(CODE, "template.html"), "utf8");
// The stylesheet's ?v= changes whenever style.css does, so browsers never keep an old copy.
const cssVersion = createHash("sha1").update(fs.readFileSync(path.join(SITE, "style.css"))).digest("hex").slice(0, 8);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LONG_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];

// ---------- helpers ----------

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function slugify(s) {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "note";
}

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".") && e.name !== ".nojekyll") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
}

function gitDate(file) {
  try {
    const d = execFileSync("git", ["log", "-1", "--format=%cI", "--", file], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (d) return new Date(d);
  } catch {}
  return fs.statSync(file).mtime;
}

function toDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v;
  const d = new Date(String(v).length === 10 ? v + "T12:00:00Z" : v);
  return isNaN(d) ? null : d;
}

const shortDate = (d) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const longDate = (d) => `${LONG_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;

function page({ title, description, content, footer, current }) {
  const values = { title: esc(title), description: esc(description), content, footer, cssVersion };
  for (const tab of ["About", "Writing", "Notes"]) values["current" + tab] = current === tab ? ' aria-current="page"' : "";
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => values[k] ?? "");
}

// ---------- read notes ----------

const allFiles = fs.existsSync(NOTES) ? walk(NOTES) : [];
const siteFiles = walk(SITE);
const attachments = new Map(); // lowercased file name -> site URL, so [[story.png]] works anywhere
const urlOf = (base, f) => "/" + path.relative(base, f).split(path.sep).map(encodeURIComponent).join("/");
for (const f of siteFiles) if (!f.endsWith(".html")) attachments.set(path.basename(f).toLowerCase(), urlOf(SITE, f));
for (const f of allFiles) if (!f.endsWith(".md")) attachments.set(path.basename(f).toLowerCase(), urlOf(ROOT, f));

const notes = [];
for (const file of allFiles.filter((f) => f.endsWith(".md"))) {
  let raw = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  let props = {};
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) {
    try { props = YAML.parse(fm[1]) || {}; } catch (e) { console.warn(`! bad properties in ${file}: ${e.message}`); }
    raw = raw.slice(fm[0].length);
  }
  if (props.draft === true || props.publish === false) continue;
  const name = path.basename(file, ".md");
  const title = (props.title ? String(props.title) : name).replace(/'/g, "\u2019");
  notes.push({
    file, name, title, props, body: raw,
    slug: slugify(name),
    date: toDate(props.date) || gitDate(file),
    pinned: props.pinned === true,
    links: new Set(),
  });
}

// Obsidian resolves links by file name, ignoring case and folders.
const byName = new Map();
for (const n of notes) {
  byName.set(n.name.toLowerCase(), n);
  for (const a of [].concat(n.props.aliases || n.props.alias || [])) byName.set(String(a).toLowerCase(), n);
}
const findNote = (target) => byName.get(target.trim().replace(/\.md$/i, "").split("/").pop().toLowerCase());

// ---------- markdown ----------

const md = new MarkdownIt({ html: true, linkify: true, typographer: true, breaks: true })
  .use(footnote).use(mark);

// [[wikilinks]] and ![[embeds]]
md.inline.ruler.before("link", "wikilink", (state, silent) => {
  const src = state.src, pos = state.pos;
  const embed = src.charCodeAt(pos) === 0x21; // !
  const start = embed ? pos + 1 : pos;
  if (!src.startsWith("[[", start)) return false;
  const end = src.indexOf("]]", start + 2);
  if (end < 0) return false;
  const inner = src.slice(start + 2, end);
  if (!inner || inner.includes("\n")) return false;
  if (!silent) {
    const t = state.push("wikilink", "", 0);
    t.meta = { inner, embed };
  }
  state.pos = end + 2;
  return true;
});

md.renderer.rules.wikilink = (tokens, idx, _opts, env) => {
  const { inner, embed } = tokens[idx].meta;
  let [target, alias] = inner.split("|");
  let heading = "";
  const hash = target.indexOf("#");
  if (hash >= 0) { heading = target.slice(hash + 1); target = target.slice(0, hash); }
  target = target.trim();

  if (embed && /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(target)) {
    const url = attachments.get(path.basename(target).toLowerCase());
    if (!url) { console.warn(`! missing image ${target} in ${env.note.name}`); return ""; }
    const size = alias && /^\d+(x\d+)?$/.test(alias.trim()) ? alias.trim().split("x") : null;
    const dims = size ? ` width="${size[0]}"${size[1] ? ` height="${size[1]}"` : ""}` : "";
    const alt = size || !alias ? path.basename(target).replace(/\.[^.]+$/, "") : alias;
    return `<img src="${url}" alt="${esc(alt)}"${dims} loading="lazy">`;
  }
  if (!target) { // [[#Heading]] within the same note
    return `<a href="#${slugify(heading)}">${esc(alias || heading)}</a>`;
  }
  const file = attachments.get(path.basename(target).toLowerCase());
  if (file) return `<a href="${file}">${esc(alias || target)}</a>`;

  const label = esc((alias || (heading ? `${target} › ${heading}` : target)).trim());
  const note = findNote(target);
  if (!note) return `<span class="missing" title="Not written yet">${label}</span>`;
  env.note.links.add(note);
  return `<a class="wikilink" href="/notes/${note.slug}.html${heading ? "#" + slugify(heading) : ""}">${label}</a>`;
};

// [text](Other note.md) links between notes
const defaultLinkOpen = md.renderer.rules.link_open || ((t, i, o, e, s) => s.renderToken(t, i, o));
md.renderer.rules.link_open = (tokens, idx, opts, env, self) => {
  const href = tokens[idx].attrGet("href") || "";
  if (!/^[a-z]+:/i.test(href)) {
    const [p, h] = decodeURIComponent(href).split("#");
    if (p.endsWith(".md")) {
      const note = findNote(p);
      if (note) {
        env.note.links.add(note);
        tokens[idx].attrSet("href", `/notes/${note.slug}.html${h ? "#" + slugify(h) : ""}`);
      }
    }
  }
  return defaultLinkOpen(tokens, idx, opts, env, self);
};

// Heading anchors, so [[Note#Heading]] can land on them.
md.core.ruler.push("heading_ids", (state) => {
  const seen = new Map();
  for (let i = 0; i < state.tokens.length; i++) {
    const t = state.tokens[i];
    if (t.type !== "heading_open") continue;
    const text = state.tokens[i + 1].children.filter((c) => c.type === "text" || c.type === "code_inline").map((c) => c.content).join("");
    let id = slugify(text);
    const n = seen.get(id) || 0;
    seen.set(id, n + 1);
    if (n) id += "-" + n;
    t.attrSet("id", id);
  }
});

// Obsidian callouts: > [!type]- Title
md.core.ruler.after("block", "callouts", (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== "blockquote_open") continue;
    const p = tokens[i + 1], inline = tokens[i + 2];
    if (!p || p.type !== "paragraph_open" || inline.type !== "inline") continue;
    const m = inline.content.match(/^\[!([\w-]+)\]([+-]?)[ \t]*(.*)(?:\n|$)/);
    if (!m) continue;
    const [whole, type, fold, rawTitle] = m;
    const title = md.renderInline(rawTitle || type[0].toUpperCase() + type.slice(1), state.env);
    const rest = inline.content.slice(whole.length);
    if (rest.trim()) {
      inline.content = rest; // parsed by the inline step that runs next
    } else {
      tokens.splice(i + 1, 3); // drop the now-empty first paragraph
    }
    let depth = 0, close = -1;
    for (let j = i; j < tokens.length; j++) {
      if (tokens[j].type === "blockquote_open") depth++;
      if (tokens[j].type === "blockquote_close" && --depth === 0) { close = j; break; }
    }
    const kind = esc(type.toLowerCase());
    const open = new state.Token("html_block", "", 0);
    const end = new state.Token("html_block", "", 0);
    // An empty dropdown whose title links to a note shows that note inside it.
    const link = rawTitle.match(/\[\[([^\]|#]+)/);
    const linked = fold && close === i + 1 && link ? findNote(link[1]) : null;
    if (linked && linked !== state.env.note) {
      linked.embedded = true;
      const summary = title.replace(/<a\b[^>]*>([\s\S]*?)<\/a>/g, "$1"); // clicking the title opens the dropdown
      open.content = `<details class="callout fold callout-${kind}"${fold === "+" ? " open" : ""}><summary>${summary}</summary><div class="callout-body">\n${noteHtml(linked)}`;
      end.content = `</div></details>\n`;
    } else if (fold) {
      open.content = `<details class="callout fold callout-${kind}"${fold === "+" ? " open" : ""}><summary>${title}</summary><div class="callout-body">\n`;
      end.content = `</div></details>\n`;
    } else {
      open.content = `<aside class="callout callout-${kind}"><p class="callout-title">${title}</p>\n`;
      end.content = `</aside>\n`;
    }
    tokens[i] = open;
    if (close > 0) tokens[close] = end;
  }
});

function renderNote(n) {
  let src = n.body.replace(/%%[\s\S]*?%%/g, ""); // Obsidian comments
  // If the note starts with a "# Heading" equal to its title, don't show the title twice.
  const h1 = src.match(/^\s*#\s+(.+)\n/);
  if (h1 && h1[1].trim().toLowerCase() === n.title.toLowerCase()) src = src.slice(h1[0].length);
  return md.render(src, { note: n });
}

function noteHtml(n) {
  if (n.html === undefined) { n.html = ""; n.html = renderNote(n); } // "" first guards against loops
  return n.html;
}

// A top-level page (about.md, writing.md) read the same way as a note.
function readPage(name) {
  const file = path.join(ROOT, name);
  let body = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "") : "";
  const fm = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) body = body.slice(fm[0].length);
  const n = { file, name: path.basename(name, ".md"), title: "", body, links: new Set() };
  return { html: renderNote(n), date: fs.existsSync(file) ? gitDate(file) : new Date() };
}

// ---------- write the site ----------

fs.rmSync(OUT, { recursive: true, force: true });
const copy = (base, f, rel = path.relative(base, f)) => {
  fs.mkdirSync(path.join(OUT, path.dirname(rel)), { recursive: true });
  if (f.endsWith(".html")) {
    const html = fs.readFileSync(f, "utf8").replace(/style\.css\?v=\w+/g, `style.css?v=${cssVersion}`);
    fs.writeFileSync(path.join(OUT, rel), html);
  } else fs.copyFileSync(f, path.join(OUT, rel));
};
for (const f of siteFiles) copy(SITE, f);
for (const f of allFiles) if (!f.endsWith(".md") && !f.endsWith(".html")) copy(ROOT, f); // images in notes/
fs.mkdirSync(path.join(OUT, "notes"), { recursive: true });

const monthYear = (d) => `${LONG_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

const about = readPage("about.md");
fs.writeFileSync(path.join(OUT, "index.html"), page({
  title: "Ethan Cramer",
  description: "Ethan Cramer, writer from the Texas Blackland.",
  current: "About",
  content: `<h1 class="hidden">About</h1>
<section class="box about">
  <picture class="about-photo">
    <source type="image/webp" srcset="/images/ethan-800.webp 800w, /images/ethan-1400.webp 1400w" sizes="(max-width: 860px) 100vw, 700px">
    <img src="/images/ethan-800.jpg" srcset="/images/ethan-800.jpg 800w, /images/ethan-1400.jpg 1400w" sizes="(max-width: 860px) 100vw, 700px" width="800" height="760" alt="Ethan Cramer, smiling, sitting in the bed of a pickup truck with trees behind him.">
  </picture>
  ${about.html.trim()}
</section>`,
  footer: `Updated ${monthYear(about.date)}.`,
}));

const writing = readPage("writing.md");
fs.writeFileSync(path.join(OUT, "writing.html"), page({
  title: "Ethan Cramer — Writing",
  description: "Ethan Cramer, writer.",
  current: "Writing",
  content: `<h1 class="hidden">Writing</h1>\n${writing.html.replace(/<ul>/g, '<ul class="entries">').trim()}`,
  footer: `Updated ${monthYear(writing.date)}.`,
}));

for (const n of notes) noteHtml(n);

const slugs = new Map();
for (const n of notes) {
  if (slugs.has(n.slug)) console.warn(`! "${n.name}" and "${slugs.get(n.slug)}" have the same web address; one will be overwritten`);
  slugs.set(n.slug, n.name);
  const backlinks = notes.filter((o) => o !== n && o.links.has(n)).sort((a, b) => a.title.localeCompare(b.title));
  const content = `<article class="note">
<h1>${esc(n.title)}</h1>
${n.html}${backlinks.length ? `
<section class="backlinks">
<h2>Linked from</h2>
<ul class="entries">
${backlinks.map((b) => `  <li><a class="wikilink" href="/notes/${b.slug}.html">${esc(b.title)}</a></li>`).join("\n")}
</ul>
</section>` : ""}
<p class="back"><a href="/notes/">&larr; Notes</a></p>
</article>`;
  const description = n.props.description ? String(n.props.description) : `${n.title}, a note by Ethan Cramer.`;
  fs.writeFileSync(path.join(OUT, "notes", n.slug + ".html"),
    page({ title: `Ethan Cramer — ${n.title}`, description, content, current: "Notes", footer: `Updated ${longDate(n.date)}.` }));
}

const listed = notes.filter((n) => !n.embedded);
const sorted = [...listed].sort((a, b) => (b.pinned - a.pinned) || (b.date - a.date) || a.title.localeCompare(b.title));
const latest = listed.reduce((d, n) => (n.date > d ? n.date : d), new Date(0));
const list = sorted.map((n) =>
  `  <li><a href="/notes/${n.slug}.html">${esc(n.title)}</a> <span class="year">${n.pinned ? "pinned" : shortDate(n.date)}</span></li>`).join("\n");
fs.writeFileSync(path.join(OUT, "notes", "index.html"), page({
  title: "Ethan Cramer — Notes",
  description: "Notes by Ethan Cramer.",
  current: "Notes",
  content: `<h1 class="hidden">Notes</h1>\n<ul class="entries">\n${list}\n</ul>`,
  footer: listed.length ? `Updated ${longDate(latest)}.` : "",
}));

console.log(`Built ${notes.length} note${notes.length === 1 ? "" : "s"} into code/_site/`);
