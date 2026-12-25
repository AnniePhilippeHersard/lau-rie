// Accès aux données : Supabase si configuré, sinon mode démonstration.
import { SUPABASE, SITE_URL } from "./config.js";

// Adresse du projet seule : on retire un éventuel « /rest/v1/ » (ou « / ») collé par erreur
const BASE = String(SUPABASE.url || "").trim().replace(/\/(rest|auth|storage|functions)\/v1\/?$/i, "").replace(/\/+$/, "");
export const DEMO = !BASE || !SUPABASE.anonKey;

let clientPromise = null;
export function getClient() {
  if (DEMO) return Promise.resolve(null);
  if (!clientPromise) {
    // supabase-js 2.45.4 hébergé avec le site (build UMD -> window.supabase)
    clientPromise = (window.supabase ? Promise.resolve() : loadScript(new URL("../vendor/supabase.min.js", import.meta.url).href))
      .then(() => window.supabase.createClient(BASE, SUPABASE.anonKey));
  }
  return clientPromise;
}

export function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Chargement impossible : ${src}`));
    document.head.append(s);
  });
}

export function publicUrl(bucket, path) {
  return `${BASE}/storage/v1/object/public/${bucket}/${String(path).split("/").map(encodeURIComponent).join("/")}`;
}

// Adresse de base du site (sans « / » final), pour les liens et QR codes
export function siteBase() {
  if (SITE_URL) return SITE_URL.replace(/\/$/, "");
  return location.href.split("#")[0].split("?")[0].replace(/\/[^/]*$/, "");
}
export const galleryLink = (code) => `${siteBase()}/galerie.html${code ? "#k=" + encodeURIComponent(code) : ""}`;

// ---------------------------------------------------------------- contenu public
// Textes (site_public), bibliothèque de photos (portfolio) et avis publiés.
// À la publication, les photos sont copiées dans photos/ avec un nom parlant : LR_PHOTOS donne ce nom.
// Une photo ajoutée depuis n'y est pas encore : elle vient de Supabase jusqu'à la publication suivante.
const COPIES = globalThis.LR_PHOTOS || {};
const pfUrl = (x, file) => (!file ? null : COPIES[x.storage_path] ? "photos/" + COPIES[x.storage_path] + "-" + file : publicUrl("portfolio", file));
export async function loadPublic() {
  if (DEMO) return { content: null, portfolio: [], reviews: null };
  // Lecture directe de l'API REST (sans charger supabase-js, 110 Ko, sur les pages publiques).
  // Les règles RLS ne laissent passer que le contenu public.
  const [s, p, r] = await Promise.all([
    // Copie publique, sans les séances masquées (11e migration) ; sinon l'ancienne table
    rest("site_public?select=content&id=eq.1").then((x) => (x.length ? x : Promise.reject())).catch(() => rest("site_settings?select=content&id=eq.1")),
    rest("portfolio?select=*&order=position.asc,created_at.desc"),
    rest("reviews?select=id,who,ctx,body,image_path&order=position.asc,created_at.desc"),
  ]);
  return {
    content: s[0]?.content ?? null,
    portfolio: p.map((x) => ({ ...x, url: pfUrl(x, x.storage_path), thumb: pfUrl(x, x.thumb_path), mid: pfUrl(x, x.mid_path) })),
    reviews: r,
  };
}
async function rest(q) {
  const res = await fetch(`${BASE}/rest/v1/${q}`, {
    headers: { apikey: SUPABASE.anonKey, Accept: "application/json" },
  });
  if (!res.ok) throw new Error("Contenu indisponible (" + res.status + ")");
  return res.json();
}
export function libraryOf(portfolio) {
  const lib = {};
  portfolio.forEach((p) => { lib[p.storage_path] = p; });
  return lib;
}

// ---------------------------------------------------------------- autres fonctions publiques (sans session)
export async function callFn(name, payload) {
  const res = await fetch(`${BASE}/functions/v1/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: SUPABASE.anonKey },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ---------------------------------------------------------------- fonction « gallery »
const NO_NET = "Connexion impossible. Vérifiez votre réseau et réessayez.";
export async function callGallery(payload) {
  const res = await fetch(`${BASE}/functions/v1/gallery`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: SUPABASE.anonKey },
    body: JSON.stringify(payload),
  }).catch(() => { throw new Error(NO_NET); }); // pas d'« err.status » : la demande n'est jamais arrivée
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || NO_NET);
    err.status = res.status;
    throw err;
  }
  return data;
}
