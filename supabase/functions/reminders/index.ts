// Edge Function « reminders » : rappel aux clients avant la fermeture de leur galerie.
//
// Appelée une fois par jour par Supabase Cron (Integrations → Cron) avec l'en-tête
//   x-cron-secret: <CRON_SECRET>
// Pour chaque galerie en ligne dont le rappel est activé et dont la date de fermeture
// approche (remind_days jours avant), envoie un e-mail aux clients puis note la date d'envoi.
//
// Secrets : CRON_SECRET, RESEND_API_KEY, REMIND_FROM (adresse d'un domaine vérifié chez Resend,
// ex. « lau.rie <bonjour@lau-rie.fr> »), SITE_URL (ex. https://lau-rie.fr).
// Déploiement : supabase functions deploy reminders --no-verify-jwt

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const DEFAULT_SUBJ = "Votre galerie ferme le {date}";
const DEFAULT_BODY = "Bonjour {clients},\n\nVotre galerie reste en ligne jusqu'au {date}. Pensez à télécharger vos photos préférées en haute définition avant cette date.\n\nLien : {lien}\nCode : {code}\n\nUne question ? Répondez simplement à cet e-mail.\n\nÀ bientôt,\nlau.rie";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

Deno.serve(async (req) => {
  const secret = Deno.env.get("CRON_SECRET") ?? "";
  const given = req.headers.get("x-cron-secret") ?? "";
  if (secret.length < 16 || !safeEqual(given, secret)) return json({ error: "Accès refusé" }, 401);

  const { data: settings, error: setErr } = await supabase.from("site_settings").select("content").eq("id", 1).maybeSingle();
  // Réglages illisibles : on ne fait rien (le ménage « jamais » serait ignoré, les modèles d'e-mails aussi)
  if (setErr) return json({ error: "Réglages illisibles : " + setErr.message }, 500);
  const c = (settings?.content ?? {}) as Record<string, string>;
  // Ménage, même sans e-mails branchés : aperçus des galeries fermées depuis longtemps
  const archived = await purgeOld(c);
  const emptied = await purgeTrash();

  const key = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("REMIND_FROM");
  if (!key || !from) return json({ error: "RESEND_API_KEY et REMIND_FROM sont nécessaires", archived, emptied }, 503);
  const site = (Deno.env.get("SITE_URL") ?? "").replace(/\/$/, "");
  const subjTpl = c.mailSubj || DEFAULT_SUBJ;
  const bodyTpl = c.mailBody || DEFAULT_BODY;

  const now = new Date();
  const { data: rows, error } = await supabase.from("galleries")
    .select("id, title, client_name, client_email, owner_code, expires_at, remind_days")
    .eq("status", "published").eq("remind", true).is("reminded_at", null)
    .not("client_email", "is", null).not("expires_at", "is", null)
    .gt("expires_at", now.toISOString());
  if (error) return json({ error: error.message }, 500);

  let sent = 0;
  const failed: string[] = [];
  for (const g of rows ?? []) {
    const exp = new Date(g.expires_at);
    // Comparaison au jour près (heure de Paris) : l'e-mail part bien le jour affiché dans l'espace photographe
    if (parisDay(now) < parisDay(new Date(exp.getTime() - (g.remind_days ?? 30) * 864e5))) continue;

    // Réservé avant l'envoi : deux passages simultanés ne peuvent pas envoyer deux fois
    const { data: mine, error: me } = await supabase.from("galleries").update({ reminded_at: now.toISOString() })
      .eq("id", g.id).is("reminded_at", null).select("id");
    if (me || !(mine ?? []).length) { if (me) failed.push(g.title); continue; }

    const date = exp.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" });
    const link = `${site}/galerie.html${g.owner_code ? "#k=" + encodeURIComponent(g.owner_code) : ""}`;
    const fill = (s: string) => s
      .replace(/\{clients\}/g, g.client_name || g.title)
      .replace(/\{date\}/g, date)
      .replace(/\{lien\}/g, link)
      .replace(/\{code\}/g, g.owner_code ?? "");

    let res: Response | null = null;
    try { res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: g.client_email,
        subject: fill(subjTpl).replace(/[\r\n\t]+/g, " "),
        text: fill(bodyTpl),
        html: `<div style="font-family:Georgia,serif;font-size:16px;line-height:1.6;color:#1B1A17">${esc(fill(bodyTpl)).replace(/\n/g, "<br>")}</div>`,
        ...(c.mail && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(c.mail) ? { reply_to: c.mail } : {}),
      }),
    }); } catch (e) { console.error("rappel", g.id, e); }
    if (!res?.ok) {
      failed.push(g.title);
      if (res) console.error("rappel", g.id, res.status, await res.text().catch(() => ""));
      await supabase.from("galleries").update({ reminded_at: null }).eq("id", g.id); // nouvel essai demain
      continue;
    }
    sent++;
  }
  return json({ ok: true, sent, failed, archived, emptied });
});

const parisDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Europe/Paris" });

// Galeries fermées depuis plus de « purgeMonths » mois (réglage de l'espace photographe,
// 3 par défaut, 0 = jamais) : aperçus et miniatures supprimés, la fiche reste (archived_at).
// La photographe peut rouvrir la galerie en réimportant le même dossier depuis Lightroom.
async function purgeOld(c: Record<string, unknown>) {
  const months = c.purgeMonths == null || c.purgeMonths === "" ? 3 : Number(c.purgeMonths);
  if (!Number.isFinite(months) || months <= 0) return 0;
  const limit = new Date();
  limit.setMonth(limit.getMonth() - months);
  const { data: gs, error } = await supabase.from("galleries").select("id")
    .is("archived_at", null).not("expires_at", "is", null).lt("expires_at", limit.toISOString()).limit(20);
  if (error) return 0; // 7e migration pas encore exécutée
  let n = 0;
  for (const g of gs ?? []) {
    // Par pages : la base renvoie 1 000 lignes au plus
    const files: string[] = [];
    let ok = true;
    for (let i = 0; ; i += 1000) {
      const { data: ph, error: pe } = await supabase.from("photos").select("preview_path, thumb_path").eq("gallery_id", g.id).order("id").range(i, i + 999);
      if (pe) { ok = false; break; }
      files.push(...(ph ?? []).flatMap((p) => [p.preview_path, p.thumb_path]).filter(Boolean) as string[]);
      if ((ph ?? []).length < 1000) break;
    }
    for (let i = 0; i < files.length && ok; i += 100) {
      const { error: re } = await supabase.storage.from("galleries").remove(files.slice(i, i + 100));
      if (re) { ok = false; console.error("ménage", g.id, re.message); }
    }
    if (!ok) continue;
    await supabase.from("galleries").update({ archived_at: new Date().toISOString() }).eq("id", g.id);
    n++;
  }
  return n;
}

// Corbeille : vidée après 30 jours, même si personne n'ouvre l'espace photographe.
// trash_files (12e migration) écarte tout fichier encore utilisé par une photo en ligne.
async function purgeTrash() {
  const limit = new Date(Date.now() - 30 * 864e5).toISOString();
  const { data: rows, error } = await supabase.from("trash").select("id").lt("deleted_at", limit).order("deleted_at").limit(300);
  if (error) return 0;
  let n = 0;
  for (const t of rows ?? []) {
    const { data, error: fe } = await supabase.rpc("trash_files", { p_id: t.id });
    if (fe) { console.error("corbeille", t.id, fe.message); continue; }
    const files = (data ?? []) as string[];
    let ok = true;
    for (let i = 0; i < files.length && ok; i += 100) {
      const { error: re } = await supabase.storage.from("galleries").remove(files.slice(i, i + 100));
      if (re) { ok = false; console.error("corbeille", t.id, re.message); }
    }
    if (!ok) continue; // la ligne reste : nouvel essai demain
    const { error: de } = await supabase.from("trash").delete().eq("id", t.id);
    if (!de) n++;
  }
  return n;
}
