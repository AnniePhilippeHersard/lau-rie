-- =====================================================================
--  13e migration : la table des réglages n'est plus lisible par les visiteurs
--  À exécuter APRÈS la mise en ligne du site qui lit « site_public »
--  (11e migration). Avant cela, le site public perdrait ses textes.
--  Les droits d'écriture ne changent pas.
-- =====================================================================
drop policy if exists site_settings_public_read on public.site_settings;
drop policy if exists site_settings_admin_read on public.site_settings;
create policy site_settings_admin_read on public.site_settings
  for select to authenticated using ((select public.is_admin()));
revoke select on public.site_settings from anon;
