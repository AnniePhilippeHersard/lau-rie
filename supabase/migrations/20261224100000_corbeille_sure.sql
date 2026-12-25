-- =====================================================================
--  12e migration : corbeille en une seule opération, cœurs, numéros de devis
--  Chaque fonction réussit en entier ou n'a aucun effet : plus de galerie
--  à moitié supprimée ou à moitié restaurée. À exécuter après la 11e.
--  Rien n'est supprimé ni modifié dans les données existantes.
-- =====================================================================

-- La sauvegarde et le ménage du serveur lisent ces tables
grant select on public.bookings, public.site_history, public.trash to service_role;
grant delete on public.trash to service_role;

-- ---------------------------------------------------------------------
--  Mettre une galerie à la corbeille : tout est relu en base (et non dans
--  l'écran ouvert, qui peut être incomplet ou montrer une autre galerie)
-- ---------------------------------------------------------------------
create or replace function public.trash_gallery(p_id uuid)
returns uuid language plpgsql volatile security definer
set search_path = ''
as $$
declare
  g      public.galleries;
  v_id   uuid;
begin
  if not public.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into g from public.galleries where id = p_id for update; -- un import en cours attend, puis échoue proprement
  if not found then raise exception 'Cette galerie n''existe plus.'; end if;
  insert into public.trash (kind, label, gallery_id, payload, files)
  values ('gallery', left(g.title, 300), g.id,
    jsonb_build_object(
      'gallery',    to_jsonb(g) - 'access_code_hash',
      'photos',     coalesce((select jsonb_agg(to_jsonb(p) order by p.position, p.created_at) from public.photos p where p.gallery_id = g.id), '[]'::jsonb),
      'selections', coalesce((select jsonb_agg(to_jsonb(s)) from public.selections s where s.gallery_id = g.id), '[]'::jsonb),
      'favs',       coalesce((select jsonb_agg(to_jsonb(f)) from public.photo_favs f where f.gallery_id = g.id), '[]'::jsonb),
      'reviews',    coalesce((select jsonb_agg(r.id) from public.reviews r where r.gallery_id = g.id), '[]'::jsonb),
      'bookings',   coalesce((select jsonb_agg(b.id) from public.bookings b where b.gallery_id = g.id), '[]'::jsonb)),
    coalesce((select array_agg(x.f) from public.photos p cross join lateral (values (p.preview_path), (p.thumb_path)) x(f)
               where p.gallery_id = g.id and x.f is not null), '{}'::text[]))
  returning id into v_id;
  update public.galleries set cover_photo_id = null where id = g.id;
  delete from public.galleries where id = g.id;
  return v_id;
end;
$$;

-- Une seule photo
create or replace function public.trash_photo(p_id uuid)
returns uuid language plpgsql volatile security definer
set search_path = ''
as $$
declare
  p      public.photos;
  g      public.galleries;
  v_id   uuid;
begin
  if not public.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into p from public.photos where id = p_id for update;
  if not found then raise exception 'Cette photo n''existe plus.'; end if;
  select * into g from public.galleries where id = p.gallery_id;
  insert into public.trash (kind, label, gallery_id, payload, files)
  values ('photo', left(p.filename || ' (' || g.title || ')', 300), g.id,
    jsonb_build_object(
      'photo', to_jsonb(p),
      'cover', coalesce(g.cover_photo_id = p.id, false),
      'favs',  coalesce((select jsonb_agg(to_jsonb(f)) from public.photo_favs f where f.photo_id = p.id), '[]'::jsonb)),
    array_remove(array[p.preview_path, p.thumb_path], null))
  returning id into v_id;
  update public.galleries set cover_photo_id = null where id = g.id and cover_photo_id = p.id;
  delete from public.photos where id = p.id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------
--  Restaurer. Renvoie « ok » ou « galerie_absente » (photo dont la galerie
--  est elle-même à la corbeille). Un code déjà repris par une autre galerie
--  déclenche l'erreur habituelle, et rien n'est modifié.
--  Lit aussi les éléments mis à la corbeille avant cette migration.
-- ---------------------------------------------------------------------
create or replace function public.restore_trash(p_id uuid)
returns text language plpgsql volatile security definer
set search_path = ''
as $$
declare
  t      public.trash;
  dflt   jsonb;
  v_gal  uuid;
  v_cov  uuid;
begin
  if not public.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into t from public.trash where id = p_id for update;
  if not found then raise exception 'Cet élément n''est plus dans la corbeille.'; end if;
  dflt := jsonb_build_object('created_at', t.deleted_at, 'hidden_from_guests', false, 'position', 0);

  if t.kind = 'photo' then
    v_gal := coalesce((t.payload -> 'photo' ->> 'gallery_id')::uuid, t.gallery_id);
    if not exists (select 1 from public.galleries where id = v_gal) then return 'galerie_absente'; end if;
    insert into public.photos
      select r.* from jsonb_populate_record(null::public.photos, dflt || jsonb_strip_nulls(t.payload -> 'photo')) r
      on conflict (id) do nothing;
    if t.payload -> 'cover' = 'true'::jsonb then
      update public.galleries set cover_photo_id = (t.payload -> 'photo' ->> 'id')::uuid where id = v_gal and cover_photo_id is null;
    end if;
  else
    v_gal := (t.payload -> 'gallery' ->> 'id')::uuid;
    v_cov := (t.payload -> 'gallery' ->> 'cover_photo_id')::uuid;
    insert into public.galleries
      select r.* from jsonb_populate_record(null::public.galleries,
        jsonb_build_object('created_at', t.deleted_at, 'slug', v_gal::text, 'status', 'draft', 'allow_download', true, 'allow_selection', true,
          'guest_hd', false, 'notify', true, 'remind', false, 'remind_days', 30, 'visits', 0)
        || (jsonb_strip_nulls(t.payload -> 'gallery') - 'cover_photo_id')) r
      on conflict (id) do nothing;
    insert into public.photos
      select r.* from jsonb_array_elements(coalesce(t.payload -> 'photos', '[]'::jsonb)) x
        cross join lateral jsonb_populate_record(null::public.photos, dflt || jsonb_strip_nulls(x)) r
       where r.gallery_id = v_gal
      on conflict (id) do nothing;
    insert into public.selections
      select r.* from jsonb_array_elements(coalesce(t.payload -> 'selections', '[]'::jsonb)) x
        cross join lateral jsonb_populate_record(null::public.selections, jsonb_build_object('created_at', t.deleted_at) || jsonb_strip_nulls(x)) r
      on conflict (id) do nothing;
    update public.reviews set gallery_id = v_gal
     where gallery_id is null and id in (select x::uuid from jsonb_array_elements_text(coalesce(t.payload -> 'reviews', '[]'::jsonb)) x);
    update public.bookings set gallery_id = v_gal
     where gallery_id is null and id in (select x::uuid from jsonb_array_elements_text(coalesce(t.payload -> 'bookings', '[]'::jsonb)) x);
    update public.galleries set cover_photo_id = v_cov
     where id = v_gal and cover_photo_id is null and exists (select 1 from public.photos where id = v_cov and gallery_id = v_gal);
  end if;

  insert into public.photo_favs
    select r.* from jsonb_array_elements(coalesce(t.payload -> 'favs', '[]'::jsonb)) x
      cross join lateral jsonb_populate_record(null::public.photo_favs, x) r
     where exists (select 1 from public.photos p where p.id = r.photo_id and p.gallery_id = r.gallery_id)
    on conflict do nothing;
  delete from public.trash where id = t.id;
  return 'ok';
end;
$$;

-- ---------------------------------------------------------------------
--  Fichiers d'un élément de la corbeille que l'on peut vraiment effacer :
--  jamais ceux d'une photo en ligne, ni d'un autre élément de la corbeille.
--  (droits de l'appelant : un compte sans droits n'obtient rien)
-- ---------------------------------------------------------------------
create or replace function public.trash_files(p_id uuid)
returns text[] language sql stable security invoker
set search_path = ''
as $$
  select coalesce(array_agg(distinct x.f), '{}'::text[])
    from (select unnest(t.files) as f from public.trash t where t.id = p_id) x
   where x.f not in (select p.preview_path from public.photos p where p.preview_path is not null)
     and x.f not in (select p.thumb_path from public.photos p where p.thumb_path is not null)
     and x.f not in (select o.f from (select unnest(t.files) as f from public.trash t where t.id <> p_id) o where o.f is not null);
$$;

-- ---------------------------------------------------------------------
--  Cœurs d'un visiteur : remplacés d'un coup (fonction gallery uniquement)
-- ---------------------------------------------------------------------
create or replace function public.save_favs(p_gallery uuid, p_visitor text, p_role text, p_ids uuid[])
returns void language plpgsql volatile security definer
set search_path = ''
as $$
begin
  delete from public.photo_favs where gallery_id = p_gallery and visitor = p_visitor and photo_id <> all (coalesce(p_ids, '{}'::uuid[]));
  insert into public.photo_favs (gallery_id, photo_id, visitor, role)
    select p_gallery, x, p_visitor, p_role from unnest(coalesce(p_ids, '{}'::uuid[])) x
    on conflict (photo_id, visitor) do update set role = excluded.role;
end;
$$;

-- ---------------------------------------------------------------------
--  Numéro de devis : un compteur par année, jamais réutilisé, même si le
--  dernier devis est supprimé
-- ---------------------------------------------------------------------
create table if not exists public.quote_counters (
  year integer primary key,
  last integer not null
);
alter table public.quote_counters enable row level security;
revoke all on public.quote_counters from anon, authenticated;
grant select on public.quote_counters to service_role;

create or replace function public.next_quote_number()
returns text language plpgsql volatile security definer
set search_path = ''
as $$
declare
  y      integer := extract(year from now() at time zone 'Europe/Paris')::integer;
  v_max  integer;
  v_last integer;
begin
  if not public.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  select coalesce(max(substring(q.number from '^D-' || y || '-([0-9]{1,8})$')::integer), 0) into v_max from public.quotes q;
  insert into public.quote_counters as c (year, last) values (y, v_max + 1)
    on conflict (year) do update set last = greatest(c.last, v_max) + 1
    returning c.last into v_last;
  return 'D-' || y || '-' || case when v_last < 1000 then lpad(v_last::text, 3, '0') else v_last::text end;
end;
$$;

revoke execute on function public.trash_gallery(uuid), public.trash_photo(uuid), public.restore_trash(uuid), public.trash_files(uuid), public.next_quote_number() from public, anon;
grant execute on function public.trash_gallery(uuid), public.trash_photo(uuid), public.restore_trash(uuid), public.trash_files(uuid), public.next_quote_number() to authenticated;
grant execute on function public.trash_files(uuid) to service_role;
revoke execute on function public.save_favs(uuid, text, text, uuid[]) from public, anon, authenticated;
grant execute on function public.save_favs(uuid, text, text, uuid[]) to service_role;
