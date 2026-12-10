-- =====================================================================
--  Base : index des clés étrangères et règles d'accès simplifiées
--  (recommandations des conseillers Supabase). Les droits ne changent pas :
--  le public lit les mêmes lignes, les administratrices font les mêmes opérations.
-- =====================================================================

-- 1. Index des clés étrangères
create index if not exists bookings_gallery_id_idx    on public.bookings (gallery_id);
create index if not exists bookings_request_id_idx    on public.bookings (request_id);
create index if not exists galleries_cover_photo_idx  on public.galleries (cover_photo_id);
create index if not exists site_settings_updated_by_idx on public.site_settings (updated_by);

-- 2. Administratrices : auth.uid() calculé une fois par requête, pas à chaque ligne
drop policy if exists admins_self_read on public.admins;
create policy admins_self_read on public.admins
  for select to authenticated using (user_id = (select auth.uid()));

-- 3. Une seule règle de lecture par rôle (au lieu de deux qui se cumulent)
--    portfolio et site_settings : lecture publique inchangée ; l'écriture reste aux administratrices
drop policy if exists portfolio_admin on public.portfolio;
create policy portfolio_admin_insert on public.portfolio for insert to authenticated with check ((select public.is_admin()));
create policy portfolio_admin_update on public.portfolio for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy portfolio_admin_delete on public.portfolio for delete to authenticated using ((select public.is_admin()));

drop policy if exists site_settings_admin_write on public.site_settings;
create policy site_settings_admin_insert on public.site_settings for insert to authenticated with check ((select public.is_admin()));
create policy site_settings_admin_update on public.site_settings for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy site_settings_admin_delete on public.site_settings for delete to authenticated using ((select public.is_admin()));

--    reviews : les visiteurs lisent les avis publiés ; une personne connectée lit les avis publiés,
--    et tous les avis si elle est administratrice
drop policy if exists reviews_public_read on public.reviews;
drop policy if exists reviews_admin on public.reviews;
create policy reviews_public_read on public.reviews for select to anon
  using (status = 'published' and not is_private);
create policy reviews_read on public.reviews for select to authenticated
  using ((status = 'published' and not is_private) or (select public.is_admin()));
create policy reviews_admin_insert on public.reviews for insert to authenticated with check ((select public.is_admin()));
create policy reviews_admin_update on public.reviews for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy reviews_admin_delete on public.reviews for delete to authenticated using ((select public.is_admin()));
