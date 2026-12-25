-- =====================================================================
--  11e migration : limites anti-abus solides, purge horaire, contenu public à part
--  À exécuter AVANT de déployer les fonctions gallery et mot-de-passe.
--  Rien n'est supprimé ni modifié dans les données existantes.
-- =====================================================================

-- ---------------------------------------------------------------------
--  Clé d'un visiteur pour les limites. En IPv6, un abonné dispose d'un bloc
--  /64 entier : c'est le bloc qui compte, pas l'adresse exacte.
-- ---------------------------------------------------------------------
create or replace function public.client_key(p_ip text)
returns text language plpgsql immutable
set search_path = ''
as $$
declare
  v inet;
begin
  v := btrim(p_ip)::inet;
  if family(v) = 4 then return host(v); end if;
  if v <<= '::ffff:0:0/96'::inet then return regexp_replace(host(v), '^::ffff:', ''); end if; -- IPv4 écrite en IPv6
  return host(network(set_masklen(v, 64))) || '/64';
exception when others then
  return left(coalesce(nullif(btrim(p_ip), ''), 'inconnue'), 64);
end;
$$;

-- ---------------------------------------------------------------------
--  Essai d'un code de galerie : compter, vérifier et enregistrer en une fois.
--  Le verrou met en file les requêtes d'un même visiteur : une rafale
--  simultanée ne passe plus entre le comptage et l'enregistrement.
--  - 10 échecs en 15 minutes par visiteur : refus ;
--  - 200 échecs en tout : seuls les anciens codes invités courts (4 caractères)
--    sont refusés. Les autres sont trop longs pour être devinés, et personne
--    ne peut donc plus fermer toutes les galeries en tapant de faux codes.
-- ---------------------------------------------------------------------
create or replace function public.code_attempt(p_ip text, p_code text)
returns table (blocked boolean, gallery_id uuid, role text, state text)
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  k       text := public.client_key(p_ip);
  v_since timestamptz := clock_timestamp() - interval '15 minutes';
  v_code  text := upper(regexp_replace(coalesce(p_code, ''), '\s', '', 'g'));
  v_mine  integer;
  v_all   integer;
  hit     record;
begin
  perform pg_advisory_xact_lock(hashtextextended('code:' || k, 0));
  select count(*) filter (where a.ip = k), count(*) into v_mine, v_all
    from public.access_attempts a
   where a.slug = 'code' and not a.success and a.created_at >= v_since;
  if v_mine >= 10 or (v_all >= 200 and v_code ~ '-INV-[A-Z0-9]{4}$') then
    return query select true, null::uuid, null::text, null::text;
    return;
  end if;
  select c.gallery_id, c.role, c.state into hit from public.gallery_by_code(p_code) c;
  insert into public.access_attempts (ip, slug, success) values (k, 'code', hit.gallery_id is not null);
  return query select false, hit.gallery_id, hit.role, hit.state;
end;
$$;

-- ---------------------------------------------------------------------
--  Limite générale (formulaire de contact, mot de passe oublié) :
--  compte les demandes du visiteur (tout ce qui commence par p_group) et
--  celles de même étiquette, puis enregistre celle-ci si elle est permise.
-- ---------------------------------------------------------------------
create or replace function public.rate_take(p_ip text, p_slug text, p_group text, p_seconds integer, p_max_ip integer, p_max_slug integer)
returns table (allowed boolean, by_ip integer, by_slug integer)
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  k       text := public.client_key(p_ip);
  v_since timestamptz := clock_timestamp() - make_interval(secs => p_seconds);
  v_ip    integer;
  v_slug  integer;
begin
  -- Toujours dans cet ordre (visiteur puis étiquette) : pas d'interblocage possible
  perform pg_advisory_xact_lock(hashtextextended('ip:' || p_group || k, 0));
  perform pg_advisory_xact_lock(hashtextextended('slug:' || p_slug, 0));
  select count(*) into v_ip from public.access_attempts a
   where a.ip = k and starts_with(a.slug, p_group) and a.created_at >= v_since;
  select count(*) into v_slug from public.access_attempts a
   where a.slug = p_slug and a.created_at >= v_since;
  if v_ip >= p_max_ip or v_slug >= p_max_slug then
    return query select false, v_ip, v_slug;
    return;
  end if;
  insert into public.access_attempts (ip, slug, success) values (k, p_slug, true);
  return query select true, v_ip, v_slug;
end;
$$;

revoke execute on function public.client_key(text) from public, anon, authenticated;
revoke execute on function public.code_attempt(text, text) from public, anon, authenticated;
revoke execute on function public.rate_take(text, text, text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.client_key(text) to service_role;
grant execute on function public.code_attempt(text, text) to service_role;
grant execute on function public.rate_take(text, text, text, integer, integer, integer) to service_role;

-- ---------------------------------------------------------------------
--  Adresses IP : la politique de confidentialité annonce 24 h. La purge ne
--  passait qu'une fois par jour (donc jusqu'à 48 h) : elle passe chaque heure.
-- ---------------------------------------------------------------------
create or replace function public.purge_access_attempts()
returns void language sql security definer set search_path = '' as $$
  delete from public.access_attempts where created_at < now() - interval '22 hours 50 minutes';
$$;
revoke execute on function public.purge_access_attempts() from public, anon, authenticated;
grant execute on function public.purge_access_attempts() to service_role;

do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'purge-tentatives';
  perform cron.schedule('purge-tentatives', '7 * * * *', 'select public.purge_access_attempts()');
exception when others then
  raise notice 'pg_cron indisponible : purge automatique non programmée (%)', sqlerrm;
end;
$$;

-- ---------------------------------------------------------------------
--  Contenu lu par les visiteurs : une copie de site_settings sans les séances
--  masquées ni les réglages internes (modèles d'e-mails, réponses types…).
--  Tenue à jour toute seule à chaque enregistrement.
-- ---------------------------------------------------------------------
create table if not exists public.site_public (
  id         integer primary key default 1 check (id = 1),
  content    jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.site_public enable row level security;
drop policy if exists site_public_read on public.site_public;
create policy site_public_read on public.site_public for select to anon, authenticated using (true);
revoke all on public.site_public from anon, authenticated;
grant select on public.site_public to anon, authenticated;
grant all on public.site_public to service_role;

create or replace function public.site_public_content(c jsonb)
returns jsonb language sql immutable
set search_path = ''
as $$
  select (coalesce(c, '{}'::jsonb) - array['replies', 'mailBody', 'mailSubj', 'backupAt', 'purgeMonths'])
    || case when jsonb_typeof(c -> 'stories') = 'array' then jsonb_build_object('stories', coalesce(
         (select jsonb_agg(s.v order by s.n) from jsonb_array_elements(c -> 'stories') with ordinality as s(v, n)
           where s.v -> 'show' is distinct from 'false'::jsonb), '[]'::jsonb))
       else '{}'::jsonb end;
$$;

create or replace function public.site_settings_publish()
returns trigger language plpgsql security definer
set search_path = ''
as $$
begin
  insert into public.site_public (id, content, updated_at)
  values (1, public.site_public_content(new.content), now())
  on conflict (id) do update set content = excluded.content, updated_at = excluded.updated_at;
  return null;
end;
$$;
revoke execute on function public.site_public_content(jsonb) from public, anon, authenticated;
revoke execute on function public.site_settings_publish() from public, anon, authenticated;

drop trigger if exists site_settings_publish on public.site_settings;
create trigger site_settings_publish
  after insert or update on public.site_settings
  for each row execute function public.site_settings_publish();

insert into public.site_public (id, content)
  select 1, public.site_public_content(content) from public.site_settings where id = 1
  on conflict (id) do update set content = excluded.content, updated_at = now();
