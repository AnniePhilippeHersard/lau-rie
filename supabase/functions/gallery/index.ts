// Edge Function « gallery » : seule porte d'entrée des visiteurs vers les données privées.
//
//  POST { action: "open",    code }                                   -> galerie, photos (URL signées), rôle
//  POST { action: "select",  code, photo_ids[], notes?{id: texte} }   -> sélection des clients (mariés)
//  POST { action: "hide",    code, photo_id, hidden }                 -> masquer une photo aux invités (mariés)
//  POST { action: "review",  code, who, text, private }               -> avis des clients, relu avant publication
//  POST { action: "fav",     code, visitor, photo_ids[] }             -> cœurs d'un visiteur, comptés anonymement
//  POST { action: "contact", name, email, kind?, when?, message, website?, elapsed? } -> formulaire de contact du site
//
// Deux codes par galerie : celui des clients (« owner ») et celui de leurs invités (« guest »).
// Les invités ne voient pas les photos masquées, ne peuvent ni envoyer de sélection ni écrire d'avis.
// Le bucket « galleries » est privé : les visiteurs ne reçoivent que des URL signées (12 h).
// Anti force brute : 10 codes faux par visiteur en 15 minutes, 5 messages de contact par heure (11e migration).
// Déploiement : supabase functions deploy gallery --no-verify-jwt

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ?? "*").split(",").map((s) => s.trim()).filter(Boolean);
// Liens des photos valables 12 h : la galerie les réutilise d'une visite à l'autre (cache du navigateur)
const URL_TTL = 60 * 60 * 12;
// Essais de codes : 10 échecs par quart d'heure et par visiteur (fonction SQL code_attempt, 11e migration)
const CONTACT_WINDOW_S = 60 * 60;
const MAX_CONTACTS = 5;              // par heure et par visiteur
const CONTACTS_MAIL = 40;            // au-delà, en tout : message enregistré, mais sans e-mail
const MAX_CONTACTS_ALL = 400;        // au-delà, en tout : refus
const MIN_FILL_MS = 3000;            // formulaire rempli plus vite : robot
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function corsHeaders(origin: string): Record<string, string> {
  const allow = ALLOWED_ORIGINS.includes("*")
    ? "*"
    : ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0] ?? "";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, headers: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// Adresse du visiteur : celle posée par le proxy de Supabase (Cloudflare), jamais celle
// que le navigateur pourrait inventer en tête de X-Forwarded-For.
function clientIp(req: Request): string {
  const cf = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip");
  if (cf) return cf.trim().slice(0, 64);
  const xff = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return (xff[xff.length - 1] ?? "inconnue").slice(0, 64);
}

const str = (v: unknown, max: number) => typeof v === "string" && v.length <= max ? v.trim() : null;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

Deno.serve(async (req) => {
  const headers = corsHeaders(req.headers.get("origin") ?? "");
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405, headers);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Requête invalide" }, 400, headers);
  }
  const ip = clientIp(req);

  try {
    // Vérification de l'espace photographe (écran « Santé du site ») : aucune donnée renvoyée
    if (body.action === "health") {
      return json({ ok: true, version: "2026-12-25", mails: Boolean(Deno.env.get("RESEND_API_KEY") && Deno.env.get("NOTIFY_EMAIL")) }, 200, headers);
    }
    if (body.action === "contact") {
      const r = await contact(body, ip);
      return json(r.body, r.status, headers);
    }

    const code = str(body.code, 64);
    if (!code) return json({ error: "Entrez le code reçu avec votre lien." }, 400, headers);

    // Compte, vérifie et enregistre l'essai en une seule opération : une rafale de requêtes
    // simultanées ne peut pas passer entre le comptage et l'enregistrement.
    const { data: rows, error } = await supabase.rpc("code_attempt", { p_ip: ip, p_code: code });
    if (error) throw error;
    const row = (rows ?? [])[0] as { blocked: boolean; gallery_id: string | null; role: "owner" | "guest"; state: string } | undefined;
    if (!row || row.blocked) {
      return json({ error: "Trop de tentatives. Réessayez dans 15 minutes." }, 429, headers);
    }
    const hit = row.gallery_id ? { gallery_id: row.gallery_id, role: row.role, state: row.state } : null;
    if (!hit) {
      return json({ error: "Ce code ne correspond à aucune galerie. Vérifiez-le ou demandez-le à votre photographe." }, 401, headers);
    }
    if (hit.state === "draft") {
      return json({ error: "Cette galerie n'est pas encore en ligne. Votre photographe vous préviendra dès qu'elle sera prête." }, 403, headers);
    }
    if (hit.state === "expired") {
      return json({ error: "Cette galerie est fermée. Écrivez à votre photographe si vous avez besoin de vos photos." }, 410, headers);
    }

    const owner = hit.role === "owner";
    const gid = hit.gallery_id;
    switch (body.action) {
      case "open":
        return json(await openGallery(gid, hit.role), 200, headers);
      case "select": {
        if (!owner) return json({ error: "Seuls les clients peuvent envoyer la sélection." }, 403, headers);
        const r = await saveSelection(gid, body);
        return json(r.body, r.status, headers);
      }
      case "hide": {
        if (!owner) return json({ error: "Action réservée aux clients." }, 403, headers);
        const pid = str(body.photo_id, 40);
        if (!pid || !UUID.test(pid)) return json({ error: "Photo inconnue" }, 400, headers);
        const { error: e } = await supabase.from("photos")
          .update({ hidden_from_guests: body.hidden === true }).eq("id", pid).eq("gallery_id", gid);
        if (e) throw e;
        return json({ ok: true }, 200, headers);
      }
      case "fav": {
        const r = await saveFavs(gid, hit.role, body);
        return json(r.body, r.status, headers);
      }
      case "review": {
        if (!owner) return json({ error: "Action réservée aux clients." }, 403, headers);
        const r = await saveReview(gid, body);
        return json(r.body, r.status, headers);
      }
      default:
        return json({ error: "Action inconnue" }, 400, headers);
    }
  } catch (e) {
    console.error(e);
    return json({ error: "Erreur serveur, réessayez dans un instant." }, 500, headers);
  }
});

// Toutes les photos : la base répond par pages de 1 000 lignes au plus
async function allPhotos(gid: string, owner: boolean) {
  // deno-lint-ignore no-explicit-any
  const out: any[] = [];
  for (let i = 0; ; i += 1000) {
    let q = supabase.from("photos").select("*").eq("gallery_id", gid);
    if (!owner) q = q.eq("hidden_from_guests", false);
    const { data, error } = await q.order("position").order("created_at").order("id").range(i, i + 999);
    if (error) return { data: null, error };
    out.push(...(data ?? []));
    if ((data ?? []).length < 1000) return { data: out, error: null };
  }
}

// Liens signés par lots, dans l'ordre demandé
async function signAll(paths: string[], opts?: { download: boolean }) {
  const lots = Array.from({ length: Math.ceil(paths.length / 500) }, (_, k) => paths.slice(k * 500, k * 500 + 500));
  const res = await Promise.all(lots.map((l) => supabase.storage.from("galleries").createSignedUrls(l, URL_TTL, opts)));
  return { data: res.flatMap((r, k) => r.data ?? lots[k].map(() => ({ signedUrl: "" }))) };
}

async function openGallery(gid: string, role: "owner" | "guest") {
  const owner = role === "owner";
  const { data: g, error } = await supabase
    .from("galleries")
    .select("title, kind, client_name, event_date, allow_download, allow_selection, selection_limit, expires_at, cover_photo_id, delivery_url, delivery_expires_at, owner_code, guest_code, guest_hd, visits")
    .eq("id", gid).single();
  if (error) throw error;

  // Photos, dernière sélection, avis et compteur de visites : en parallèle
  const [{ data: photos, error: pErr }, sel, rev] = await Promise.all([
    allPhotos(gid, owner),
    owner
      ? supabase.from("selections").select("photo_ids, notes, created_at").eq("gallery_id", gid)
        .order("created_at", { ascending: false }).limit(1).maybeSingle()
      : Promise.resolve({ data: null }),
    owner ? supabase.from("reviews").select("who, body, is_private, status").eq("gallery_id", gid).maybeSingle() : Promise.resolve({ data: null }),
    supabase.from("galleries").update({ visits: (g.visits ?? 0) + 1 }).eq("id", gid),
  ]);
  if (pErr) throw pErr;

  const list = photos ?? [];
  const paths = list.map((p) => p.preview_path);
  // Miniatures (7e migration) : la grille charge une image légère, le plein écran l'aperçu 2 048 px
  const thumbPaths = list.map((p) => p.thumb_path).filter(Boolean) as string[];
  const [pv, dl, tb] = paths.length
    ? await Promise.all([
      signAll(paths),
      g.allow_download ? signAll(paths, { download: true }) : Promise.resolve({ data: [] }),
      thumbPaths.length ? signAll(thumbPaths) : Promise.resolve({ data: [] }),
    ])
    : [{ data: [] }, { data: [] }, { data: [] }];
  const previews = pv.data ?? [], downloads = dl.data ?? [];
  const thumbs = new Map<string, string>();
  (tb.data ?? []).forEach((u: { signedUrl?: string | null }, k: number) => { if (u?.signedUrl) thumbs.set(thumbPaths[k], u.signedUrl); });
  const last = sel.data ?? null, review = rev.data ?? null;

  const coverIdx = Math.max(0, list.findIndex((p) => p.id === g.cover_photo_id));
  const hd = owner || g.guest_hd;
  return {
    role,
    gallery: {
      title: g.title,
      kind: g.kind,
      client_name: g.client_name,
      event_date: g.event_date,
      allow_download: g.allow_download,
      allow_selection: owner && g.allow_selection,
      selection_limit: owner ? g.selection_limit : null,
      expires_at: g.expires_at,
      cover: previews[coverIdx]?.signedUrl ?? null,
      cover_focus: list[coverIdx] && list[coverIdx].focus_x != null ? [list[coverIdx].focus_x, list[coverIdx].focus_y] : null,
      delivery_url: hd ? g.delivery_url : null,
      delivery_expires_at: hd ? g.delivery_expires_at : null,
      hd_for_guests: g.guest_hd,
      // Les clients voient le code à transmettre à leurs invités
      guest_code: owner ? g.guest_code : null,
    },
    photos: list.map((p, i) => ({
      id: p.id,
      filename: p.filename,
      width: p.width,
      height: p.height,
      collection: p.collection,
      hidden: owner ? p.hidden_from_guests : false,
      preview: previews[i]?.signedUrl ?? null,
      thumb: (p.thumb_path && thumbs.get(p.thumb_path)) ?? null,
      download: downloads[i]?.signedUrl ?? null,
    })),
    last_selection: last,
    review,
    // Fin de validité des liens (la galerie ne réutilise un lien que s'il reste au moins 1 h)
    links_until: Date.now() + URL_TTL * 1000,
  };
}

async function saveSelection(gid: string, body: Record<string, unknown>) {
  const ids = Array.isArray(body.photo_ids)
    ? [...new Set(body.photo_ids.filter((x): x is string => typeof x === "string" && UUID.test(x)))]
    : [];
  if (!ids.length || ids.length > 5000) return { status: 400, body: { error: "Sélection vide" } };

  const { data: g } = await supabase.from("galleries")
    .select("title, client_name, allow_selection, selection_limit, notify").eq("id", gid).single();
  if (!g?.allow_selection) return { status: 403, body: { error: "La sélection n'est pas ouverte sur cette galerie." } };
  if (g.selection_limit && ids.length > g.selection_limit) {
    return { status: 400, body: { error: `Maximum ${g.selection_limit} photos.` } };
  }
  // Toutes les photos doivent appartenir à la galerie (par lots : l'URL reste courte)
  const counts = await Promise.all(Array.from({ length: Math.ceil(ids.length / 500) }, (_, k) =>
    supabase.from("photos").select("id", { count: "exact", head: true })
      .eq("gallery_id", gid).in("id", ids.slice(k * 500, k * 500 + 500))));
  if (counts.reduce((n, c) => n + (c.count ?? 0), 0) !== ids.length) return { status: 400, body: { error: "Sélection invalide" } };

  // Notes pour la retouche : seulement sur les photos choisies, 200 caractères chacune
  const notes: Record<string, string> = {};
  if (body.notes && typeof body.notes === "object") {
    for (const [k, v] of Object.entries(body.notes as Record<string, unknown>)) {
      const t = str(v, 200);
      if (t && ids.includes(k)) notes[k] = t;
    }
  }

  const { error } = await supabase.from("selections").insert({
    gallery_id: gid,
    client_name: (g.client_name || g.title).slice(0, 120),
    photo_ids: ids,
    notes: Object.keys(notes).length ? notes : null,
  });
  if (error) throw error;
  // Une nouvelle sélection repasse la galerie en « Sélection reçue »
  await supabase.from("galleries").update({ treated_at: null }).eq("id", gid);

  if (g.notify) {
    const n = Object.keys(notes).length;
    await notify(`Nouvelle sélection : ${g.title} (${ids.length} photos)`,
      `<p><strong>${esc(g.title)}</strong> a envoyé une sélection de <strong>${ids.length}</strong> photos` +
      (n ? `, dont ${n} avec une note pour la retouche` : "") + ".</p><p>Retrouvez-la dans votre espace photographe.</p>");
  }
  return { status: 200, body: { ok: true, count: ids.length } };
}

// Cœurs d'un visiteur (clients ou invités), comptés de façon anonyme pour la photographe.
// Le navigateur envoie la liste complète de ses favorites : elle remplace la précédente.
const VISITOR = /^[a-z0-9-]{16,64}$/;
async function saveFavs(gid: string, role: "owner" | "guest", body: Record<string, unknown>) {
  const visitor = str(body.visitor, 64)?.toLowerCase() ?? "";
  if (!VISITOR.test(visitor)) return { status: 400, body: { error: "Requête invalide" } };
  const ids = Array.isArray(body.photo_ids)
    ? [...new Set(body.photo_ids.filter((x): x is string => typeof x === "string" && UUID.test(x)))]
    : [];
  if (ids.length > 5000) return { status: 400, body: { error: "Requête invalide" } };
  if (ids.length) {
    // Photos de cette galerie uniquement ; les invités ne peuvent pas aimer une photo masquée
    const counts = await Promise.all(Array.from({ length: Math.ceil(ids.length / 500) }, (_, k) => {
      let q = supabase.from("photos").select("id", { count: "exact", head: true })
        .eq("gallery_id", gid).in("id", ids.slice(k * 500, k * 500 + 500));
      if (role === "guest") q = q.eq("hidden_from_guests", false);
      return q;
    }));
    if (counts.reduce((n, c) => n + (c.count ?? 0), 0) !== ids.length) return { status: 400, body: { error: "Requête invalide" } };
  }
  // Remplacés d'un coup (12e migration) : une coupure ne peut plus laisser une liste vide
  const { error } = await supabase.rpc("save_favs", { p_gallery: gid, p_visitor: visitor, p_role: role, p_ids: ids });
  if (error) throw error;
  return { status: 200, body: { ok: true } };
}

async function saveReview(gid: string, body: Record<string, unknown>) {
  const who = str(body.who, 120);
  const text = str(body.text, 600);
  const isPrivate = body.private === true;
  if (!who) return { status: 400, body: { error: "Indiquez vos prénoms." } };
  if (!text || text.length < 10) return { status: 400, body: { error: "Écrivez quelques mots, au moins une phrase." } };

  const { data: g } = await supabase.from("galleries").select("title, kind, event_date").eq("id", gid).single();
  const when = g?.event_date
    ? new Date(g.event_date + "T12:00:00Z").toLocaleDateString("fr-FR", { month: "long", year: "numeric", timeZone: "Europe/Paris" })
    : "";
  const ctx = g?.kind === "Mariage"
    ? `Mariés${when ? " en " + when : ""}`
    : `Séance ${(g?.kind || "photo").toLowerCase()}${when ? ", " + when : ""}`;
  const row = { who, body: text, ctx, is_private: isPrivate, status: "pending", updated_at: new Date().toISOString() };

  const { data: existing } = await supabase.from("reviews").select("id").eq("gallery_id", gid).maybeSingle();
  const { error } = existing
    ? await supabase.from("reviews").update(row).eq("id", existing.id)
    : await supabase.from("reviews").insert({ ...row, gallery_id: gid });
  if (error) throw error;

  await notify(`${isPrivate ? "Message" : "Avis"} de ${who} (${g?.title ?? "galerie"})`,
    `<blockquote>${esc(text)}</blockquote><p>${isPrivate ? "Message privé : il ne sera pas publié." : "À relire dans votre espace photographe, onglet Avis, avant publication."}</p>`);
  return { status: 200, body: { ok: true } };
}

async function contact(body: Record<string, unknown>, ip: string) {
  // Champ piège invisible : les robots le remplissent, les humains non
  if (str(body.website, 200)) return { status: 200, body: { ok: true } };
  const name = str(body.name, 120);
  const email = str(body.email, 200);
  const kind = str(body.kind ?? "", 40);
  const when = str(body.when ?? "", 120);
  const message = str(body.message ?? "", 3000);
  if (!name) return { status: 400, body: { error: "Indiquez votre prénom." } };
  if (!email || !EMAIL.test(email)) return { status: 400, body: { error: "Votre e-mail semble incomplet." } };
  if (!message || message.length < 5) return { status: 400, body: { error: "Écrivez quelques mots sur votre projet." } };

  const { data: lim, error: limErr } = await supabase.rpc("rate_take", {
    p_ip: ip, p_slug: "contact", p_group: "contact", p_seconds: CONTACT_WINDOW_S, p_max_ip: MAX_CONTACTS, p_max_slug: MAX_CONTACTS_ALL,
  });
  if (limErr) throw limErr;
  const slot = (lim ?? [])[0] as { allowed: boolean; by_slug: number } | undefined;
  if (!slot?.allowed) {
    return { status: 429, body: { error: "Plusieurs messages viennent d'être envoyés. Réessayez dans une heure ou écrivez directement par e-mail." } };
  }

  // Rempli en moins de 3 secondes : gardé dans « Demandes » en « Sans suite », sans e-mail.
  // Durée absente (page ouverte avant cette version) : message traité normalement.
  const tooFast = typeof body.elapsed === "number" && body.elapsed < MIN_FILL_MS;

  const { error } = await supabase.from("booking_requests").insert({
    ...(tooFast ? { status: "declined" } : {}),
    name, email, kind: kind || null, service: kind || null, message: when ? `Date envisagée : ${when}\n\n${message}` : message,
  });
  if (error) throw error;

  if (tooFast) return { status: 200, body: { ok: true } };
  // Afflux anormal : le message est gardé dans « Demandes », sans noyer la boîte mail
  if (slot.by_slug >= CONTACTS_MAIL) return { status: 200, body: { ok: true } };
  await notify(`Nouveau message : ${name}${kind ? " (" + kind.toLowerCase() + ")" : ""}`,
    `<p><strong>${esc(name)}</strong> (${esc(email)})${kind ? ", séance " + esc(kind.toLowerCase()) : ""}${when ? ", " + esc(when) : ""}</p><blockquote>${esc(message).replace(/\n/g, "<br>")}</blockquote><p>Répondez directement à cet e-mail.</p>`,
    email);
  return { status: 200, body: { ok: true } };
}

// E-mail à la photographe via Resend (facultatif : RESEND_API_KEY, NOTIFY_EMAIL, NOTIFY_FROM)
async function notify(subject: string, html: string, replyTo?: string) {
  const key = Deno.env.get("RESEND_API_KEY");
  const to = Deno.env.get("NOTIFY_EMAIL");
  if (!key || !to) return;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: Deno.env.get("NOTIFY_FROM") ?? "lau.rie <onboarding@resend.dev>",
        to,
        subject: subject.replace(/[\r\n\t]+/g, " ").slice(0, 200), // texte venu d'un formulaire : une seule ligne
        html,
        ...(replyTo ? { reply_to: replyTo } : {}),
      }),
    });
    // Refus de Resend (clé d'un autre compte, domaine non vérifié…) : visible dans les journaux
    if (!res.ok) console.error("notification refusée", res.status, (await res.text().catch(() => "")).slice(0, 300));
  } catch (e) {
    console.error("notification", e);
  }
}
