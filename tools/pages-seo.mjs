// Prépare le dossier publié par GitHub Pages :
//   - une copie du site (sans les fichiers de travail) ;
//   - une vraie page par séance (seance-….html), lisible par Google sans JavaScript ;
//   - un sitemap.xml qui les liste ;
//   - une copie des photos du site (photos/…), que Google Images peut indexer
//     (Supabase interdit l'indexation des siennes : en-tête « X-Robots-Tag: none »).
// Lancé par .github/workflows/site.yml (chaque nuit et à chaque modification du dépôt).
// Usage : node tools/pages-seo.mjs [dossier de sortie, « _site » par défaut]
// Aucune dépendance : Node 18 ou plus.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "./bundle.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.resolve(ROOT, process.argv[2] || "_site");
const SKIP = new Set([".git", ".github", "tools", "supabase", "tests", "skills-zip", "node_modules", path.basename(OUT)]);

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

// story.js est partagé avec le site : chargé tel quel (il n'importe rien)
const story = await import("data:text/javascript;base64," + Buffer.from(read("assets/js/story.js")).toString("base64"));

// 1. Copie du site
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(ROOT)) {
  if (SKIP.has(f) || f.endsWith(".md") || f.endsWith(".zip") || (f.startsWith(".") && f !== ".nojekyll")) continue;
  fs.cpSync(path.join(ROOT, f), path.join(OUT, f), { recursive: true });
}

// 2. Réglages : config.js (Supabase) et adresse officielle du site (balise canonical de index.html)
const cfg = read("assets/js/config.js");
const pick = (k) => (cfg.match(new RegExp("\\b" + k + '\\s*:\\s*"([^"]*)"')) || [])[1] || "";
const SB = { url: pick("url").trim().replace(/\/(rest|auth|storage|functions)\/v1\/?$/i, "").replace(/\/+$/, ""), key: pick("anonKey") };
const INDEX = read("index.html");
const BASE = ((INDEX.match(/<link rel="canonical" href="([^"]+)"/) || [])[1] || "https://lau-rie.fr/").replace(/\/$/, "");

// Contenus par défaut du site (core.js) : simple objet de textes et de tarifs, lu sans exécuter le reste du fichier
const DEF = (() => {
  const m = read("assets/js/core.js").match(/export const SITE_DEF = (\{[\s\S]*?\n\});/);
  try { return m ? new Function("return " + m[1])() : {}; } catch { return {}; }
})();
const LEGAL_DEF = {};
const merge = (c) => ({ ...DEF, ...Object.fromEntries(Object.entries(c || {}).filter(([, v]) => v != null && v !== "")), legal: { ...LEGAL_DEF, ...((c && c.legal) || {}) } });

// Accueil : titre, description et fiche entreprise remplis avec le contenu enregistré (lisibles sans JavaScript)
// Délais de livraison des Réglages, à la place du texte d'exemple
const low = (s) => s.charAt(0).toLowerCase() + s.slice(1), cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
function delays(h, d, all) {
  if (!d) return h;
  return h.replace(/(data-delay>)[^<]*/g, (m, a) => a + esc(low(d))).replace(/(data-delay-cap>)[^<]*/g, (m, a) => a + esc(cap(d))).replace(/(data-delay-all>)[^<]*/g, (m, a) => a + esc(cap(all || d)));
}
function wedding(S) {
  const f = path.join(OUT, "mariage.html"), L = S.legal || {};
  const h = delays(fs.readFileSync(f, "utf8"), L.delayWed || L.delay || "");
  fs.writeFileSync(f, h.replace(/(<script type="application\/ld\+json" id="ld">)[\s\S]*?(<\/script>)/, (m, a, b) => a + JSON.stringify(story.weddingLd(S, BASE)).replace(/</g, "\\u003c") + b));
}
function homepage(S, hero) {
  const L = S.legal || {}, D = L.delay || L.delayWed || "", W = L.delayWed || "";
  let h = delays(INDEX, D, W && low(W) !== low(D) ? D + ", " + low(W) + " pour un mariage" : D);
  const setMeta = (attr, key, val) => { if (val) h = h.replace(new RegExp('<meta ' + attr + '="' + key + '" content="[^"]*">'), () => '<meta ' + attr + '="' + key + '" content="' + esc(val) + '">'); };
  if (S.seoTitle) h = h.replace(/<title>[^<]*<\/title>/, () => "<title>" + esc(S.seoTitle) + "</title>");
  setMeta("name", "description", S.seoDesc);
  setMeta("property", "og:title", S.seoTitle);
  setMeta("property", "og:description", S.seoDesc);
  if (S.kicker) h = h.replace(/(<p class="kicker" id="kicker">)[^<]*(<\/p>)/, (m, a, b) => a + esc(S.kicker) + b);
  if (S.lede) h = h.replace(/(<p class="lede" id="lede">)[^<]*(<\/p>)/, (m, a, b) => a + esc(S.lede) + b);
  h = h.replace(/(<script type="application\/ld\+json" id="ld">)[\s\S]*?(<\/script>)/, (m, a, b) => a + JSON.stringify(story.businessLd(S, BASE)).replace(/</g, "\\u003c") + b);
  // Grande photo de l'accueil : connue dès le HTML (chargement prioritaire), au lieu d'attendre le JavaScript
  if (hero && hero.src) {
    const src = esc(hero.src);
    const SIZES = "(max-width: 760px) 62vw, 30vw";
    const set = hero.ss ? ' srcset="' + esc(hero.ss) + '" sizes="' + SIZES + '"' : "";
    h = h.replace('<link rel="stylesheet" href="assets/css/lau.css">', '<link rel="preload" as="image" href="' + src + '"' + (hero.ss ? ' imagesrcset="' + esc(hero.ss) + '" imagesizes="' + SIZES + '"' : "") + ' fetchpriority="high">\n<link rel="stylesheet" href="assets/css/lau.css">');
    h = h.replace('<img class="on" data-slot="hero1" data-sizes="' + SIZES + '" alt="" fetchpriority="high">', '<img class="on" data-slot="hero1" data-sizes="' + SIZES + '" alt="" fetchpriority="high"' + set + ' src="' + src + '"' + (hero.pos ? ' style="object-position:' + esc(hero.pos) + '"' : "") + ">");
  }
  fs.writeFileSync(path.join(OUT, "index.html"), h);
}

// llms.txt : résumé en texte simple pour les assistants IA (ChatGPT, Perplexity, Gemini…)
function llms(S, pages) {
  const prices = (S.prices || []).map((p) => "- " + p.name + " : " + (/mariage/i.test(p.name) ? "sur devis" : p.price + " €") + (p.detail ? " (" + p.detail + ")" : "")).join("\n");
  const txt = "# lau.rie\n\n> " + (S.seoDesc || "") + "\n\n" +
    "Photographe : " + ((S.legal && S.legal.owner) || "Laurie") + ". Basée à " + (S.city || "Nantes") + ". Zone : " + (S.area || "") + ".\n" +
    "Séances : mariages (reportage), familles, portraits, en lumière naturelle. Livraison dans une galerie privée en ligne, avec sélection des photos préférées et partage aux proches.\n\n" +
    (prices ? "## Tarifs\n\n" + prices + "\n\n" : "") +
    "## Pages\n\n- [Accueil](" + BASE + "/)\n- [Mariage](" + BASE + "/mariage.html)\n- [Contact](" + BASE + "/index.html#contact)\n- [Tarifs](" + BASE + "/index.html#tarifs)\n" +
    pages.map((p) => "- [" + p.title + "](" + BASE + "/" + p.file + ")").join("\n") + (pages.length ? "\n" : "") +
    "\nContact : " + (S.mail || "") + "\n";
  fs.writeFileSync(path.join(OUT, "llms.txt"), txt);
}

function finish(S, pages, hero) {
  // Date de publication, lue par l'écran « Santé du site »
  fs.writeFileSync(path.join(OUT, "version.json"), JSON.stringify({ built_at: new Date().toISOString(), pages: pages.length }) + "\n");
  sitemap([{ file: "mariage.html" }, ...pages]);
  homepage(S, hero);
  wedding(S);
  llms(S, pages);
  shareImage(S);
  bundles();
  narrowCsp();
}

// Photo d'aperçu choisie dans l'espace photographe (Textes et tarifs → Google) : accueil et page Mariage
function shareImage(S) {
  const u = S && S.shareImg && S.shareImg.url;
  if (!u || !SB.url || !u.startsWith(SB.url + "/storage/v1/object/public/portfolio/")) return;
  for (const f of ["index.html", "mariage.html"]) {
    const file = path.join(OUT, f); if (!fs.existsSync(file)) continue;
    const h = fs.readFileSync(file, "utf8"), h2 = h.split(BASE + "/partage.jpg").join(esc(u)).split("https://lau-rie.fr/partage.jpg").join(esc(u));
    if (h2 !== h) fs.writeFileSync(file, h2);
  }
}

// Pages publiques : un seul fichier JavaScript au lieu de cinq ou six (accueil, séances, mariage)
function bundles() {
  const js = path.join(OUT, "assets/js"), swap = {};
  for (const entry of ["site", "mariage"]) {
    fs.writeFileSync(path.join(js, entry + ".b.js"), "globalThis.LR_PHOTOS = " + JSON.stringify(COPIES) + ";\n" + bundle(js, entry));
    swap['src="assets/js/' + entry + '.js"'] = 'src="assets/js/' + entry + '.b.js"';
  }
  for (const f of fs.readdirSync(OUT).filter((x) => x.endsWith(".html"))) {
    let h = fs.readFileSync(path.join(OUT, f), "utf8"), h2 = h;
    for (const [a, b] of Object.entries(swap)) h2 = h2.split(a).join(b);
    if (h2 !== h) fs.writeFileSync(path.join(OUT, f), h2);
  }
}

// Politique de sécurité des pages : « tous les projets Supabase » (*.supabase.co) devient
// le seul projet de config.js, dans les pages publiées (le dépôt reste générique)
function narrowCsp() {
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(SB.url)) return;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
    const f = path.join(d, e.name);
    if (e.isDirectory()) return walk(f);
    if (!e.name.endsWith(".html")) return;
    const h = fs.readFileSync(f, "utf8");
    if (h.includes("https://*.supabase.co")) fs.writeFileSync(f, h.split("https://*.supabase.co").join(SB.url));
  });
  walk(OUT);
}

function sitemap(pages) {
  const urls = [{ u: BASE + "/" }, ...pages.map((p) => ({ u: BASE + "/" + p.file, images: p.images }))];
  fs.writeFileSync(path.join(OUT, "sitemap.xml"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' +
    urls.map(({ u, images }, i) => "  <url><loc>" + esc(u) + "</loc>" + (i ? "<priority>0.7</priority>" : "<priority>1.0</priority>") + (images || []).map((x) => "<image:image><image:loc>" + esc(x) + "</image:loc></image:image>").join("") + "</url>").join("\n") +
    "\n</urlset>\n");
}

// Photos copiées dans la publication : { fichier Supabase → début du nom publié }
const COPIES = {};
if (!SB.url || !SB.key) {
  console.log("Supabase n'est pas encore branché (config.js vide) : site publié sans pages de séances.");
  finish(merge({}), []);
  process.exit(0);
}

// 3. Contenu public (les mêmes lectures que le site, avec la clé publique)
async function rest(q) {
  const res = await fetch(SB.url + "/rest/v1/" + q, { headers: { apikey: SB.key, Accept: "application/json" } });
  if (!res.ok) throw new Error("Supabase a répondu " + res.status + " pour " + q.split("?")[0] + (res.status === 404 ? " : table absente, les fichiers SQL ne sont pas tous exécutés" : res.status === 401 ? " : clé publique incorrecte dans config.js" : ""));
  return res.json();
}
let rows, portfolio;
try {
  [rows, portfolio] = await Promise.all([
    rest("site_public?select=content&id=eq.1").then((x) => (x.length ? x : Promise.reject())).catch(() => rest("site_settings?select=content&id=eq.1")),
    rest("portfolio?select=*"),
  ]);
} catch (e) {
  // Le site est publié quand même, sans pages de séances : elles s'ouvrent dans l'accueil
  // (404.html les y renvoie). Avertissement visible dans l'onglet Actions.
  console.log("::warning::Contenu Supabase illisible (" + e.message + ") : site publié sans pages de séances. Vérifiez l'étape 3 du guide (les fichiers SQL) et config.js.");
  finish(merge({}), []);
  process.exit(0);
}
const content = (rows[0] && rows[0].content) || {};
const remoteUrl = (p) => SB.url + "/storage/v1/object/public/portfolio/" + String(p).split("/").map(encodeURIComponent).join("/");
const abs = (u) => (/^https?:/.test(u) ? u : BASE + "/" + u);

// Copie des photos, avec un nom parlant (« mariage-angers-… ») pris dans la première séance qui les montre.
// Une photo dont une taille n'a pas pu être copiée garde son adresse Supabase : le site reste complet.
await (async () => {
  const where = {};
  (Array.isArray(content.stories) ? content.stories : []).filter((s) => s && s.show !== false && Array.isArray(s.photos)).forEach((s) => s.photos.forEach((r) => { where[r] = where[r] || story.slugify([s.kind, s.place].filter(Boolean).join(" ")); }));
  const todo = portfolio.filter((p) => /^[\w.-]+$/.test(p.storage_path)), dir = path.join(OUT, "photos");
  fs.mkdirSync(dir, { recursive: true });
  const one = async (p) => {
    const slug = where[p.storage_path] || "photographe", files = [p.storage_path, p.thumb_path, p.mid_path].filter(Boolean);
    try {
      const got = await Promise.all(files.map(async (f) => {
        const res = await fetch(remoteUrl(f), { signal: AbortSignal.timeout(30000) });
        if (!res.ok || !/^image\//.test(res.headers.get("content-type") || "")) throw new Error(f + " : " + res.status);
        return Buffer.from(await res.arrayBuffer());
      }));
      files.forEach((f, i) => fs.writeFileSync(path.join(dir, slug + "-" + path.basename(f)), got[i]));
      COPIES[p.storage_path] = slug;
    } catch (e) { console.log("::warning::Photo non copiée, elle reste servie par Supabase (" + e.message + ")"); }
  };
  await Promise.all([...Array(6)].map(async () => { while (todo.length) await one(todo.shift()); }));
  console.log(Object.keys(COPIES).length + " photo(s) copiée(s) sur " + portfolio.length + ".");
})();
const pfUrl = (p, f) => (COPIES[p.storage_path] ? "photos/" + COPIES[p.storage_path] + "-" + f : remoteUrl(f));
const lib = {};
portfolio.forEach((p) => { lib[p.storage_path] = p; });
const DEMO = new Set(fs.readdirSync(path.join(ROOT, "assets/img/demo")).map((f) => f.replace(/\.webp$/, "")));
// Mêmes tailles que core.js : vignette, intermédiaire, originale
const ssOf = (p) => { const w = p.width || 1200, c = [[p.thumb_path, p.thumb_width], [p.mid_path, p.mid_width]].filter(([u, sw]) => u && sw && sw < w).sort((a, b) => a[1] - b[1]);
  return c.length ? c.map(([u, sw]) => pfUrl(p, u) + " " + sw + "w").join(", ") + ", " + pfUrl(p, p.storage_path) + " " + w + "w" : ""; };
const imgOf = (r) => lib[r] ? { src: pfUrl(lib[r], r), share: pfUrl(lib[r], lib[r].mid_path || r), ss: ssOf(lib[r]), w: lib[r].width || 1200, h: lib[r].height || 800, alt: lib[r].caption || "", pos: lib[r].focus_x != null ? lib[r].focus_x + "% " + lib[r].focus_y + "%" : "" }
  : DEMO.has(r) ? { src: "assets/img/demo/" + r + ".webp", w: 1200, h: 800 } : null;

// Mêmes règles que site.js : séances visibles ; les séances d'exemple n'ont pas de page
const stories = (Array.isArray(content.stories) ? content.stories : []).filter((s) => s && s.id && s.show !== false && Array.isArray(s.photos) && s.photos.length);
const isDemo = (s) => s.demo || s.photos.some((r) => DEMO.has(r));
const href = (s) => isDemo(s) ? "index.html#seance-" + s.id : story.storyFile(s);

// 4. Une page par séance, à partir de index.html
function setMeta(html, attr, key, val) {
  const re = new RegExp('<meta ' + attr + '="' + key + '" content="[^"]*">');
  return re.test(html) ? html.replace(re, () => '<meta ' + attr + '="' + key + '" content="' + esc(val) + '">') : html;
}
const files = [];
stories.forEach((s, k) => {
  if (isDemo(s)) return;
  const pics = s.photos.map(imgOf).filter(Boolean);
  if (!pics.length) return;
  const nx = stories.length > 1 ? stories[(k + 1) % stories.length] : null;
  const file = story.storyFile(s), url = BASE + "/" + file, title = story.storyTitle(s), desc = story.storyDesc(s);
  let h = INDEX;
  h = h.replace(/<title>[^<]*<\/title>/, () => "<title>" + esc(title) + "</title>");
  h = setMeta(h, "name", "description", desc);
  h = setMeta(h, "property", "og:title", title);
  h = setMeta(h, "property", "og:description", desc);
  h = setMeta(h, "property", "og:url", url);
  h = setMeta(h, "property", "og:type", "article");
  // Aperçu de partage : une photo en largeur si la séance en a une, en taille intermédiaire (plus légère)
  const og = pics.find((p) => p.w > p.h) || pics[0];
  h = setMeta(h, "property", "og:image", abs(og.share || og.src));
  h = setMeta(h, "name", "twitter:image", abs(og.share || og.src));
  h = h.replace(/<meta property="og:image:(width|height)" content="[^"]*">\n?/g, "");
  h = h.replace(/<link rel="canonical" href="[^"]*">/, () => '<link rel="canonical" href="' + esc(url) + '">');
  const ld = {
    "@context": "https://schema.org", "@type": "ImageGallery", name: s.title, description: desc, url,
    image: pics.slice(0, 6).map((p) => abs(p.src)),
    contentLocation: s.place ? { "@type": "Place", name: s.place } : undefined,
    author: { "@type": "ProfessionalService", "@id": BASE + "/#lau-rie", name: "lau.rie", url: BASE + "/" },
  };
  h = h.replace(/(<script type="application\/ld\+json" id="ld">)[\s\S]*?(<\/script>)/, (m, a, b) => a + JSON.stringify(ld).replace(/</g, "\\u003c") + b);
  h = h.replace("<body>", () => '<body data-seance="' + esc(story.storyKey(s)) + '">');
  // Liens internes : vers l'accueil (sauf les symboles SVG <use href="#…">)
  h = h.replace(/(<a\b[^>]*?\shref=")#/g, "$1index.html#");
  h = h.replace('<a class="skip" href="index.html#contenu">', '<a class="skip" href="#st-body">');
  h = h.replace('<div id="v-home">', '<div id="v-home" hidden>').replace('<div id="v-story" hidden>', '<div id="v-story">');
  const nxImg = nx ? imgOf(nx.photos[0]) : null;
  h = h.replace('<main class="wrap story" id="st-body"></main>',
    () => '<main class="wrap story" id="st-body" tabindex="-1">' + story.storyHtml(s, pics, nx, nxImg, href, "index.html#contact") + "</main>");
  fs.writeFileSync(path.join(OUT, file), h);
  files.push({ file, images: pics.map((p) => abs(p.src)), title: s.title + (s.place ? ", " + String(s.kind || "").toLowerCase() + " à " + s.place : "") });
});
finish(merge(content), files, imgOf((content.slots && content.slots.hero1) || "m-sunset"));
console.log(files.length + " page(s) de séance créée(s) : " + (files.map((f) => f.file).join(", ") || "aucune"));
