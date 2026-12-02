-- =====================================================================
--  Photos du site : une taille intermédiaire (≈ 1 600 px, côté le plus long)
--  Le site la charge à la place de l'originale (2 400 px) dans les emplacements
--  de 600 à 1 000 px de large : environ 3 fois moins lourd, même rendu.
--  Les originales ne sont ni modifiées ni supprimées.
-- =====================================================================
alter table public.portfolio add column if not exists mid_path text check (mid_path is null or char_length(mid_path) <= 400);
alter table public.portfolio add column if not exists mid_width int;
