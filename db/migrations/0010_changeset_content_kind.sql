-- ============================================================================
-- 0010: per-changeset content classification
--
--  Additive and re-runnable. Every existing changeset is `legacy` with no
--  schema version, so rolling back to a pre-0010 changeset can never relabel
--  it as semantic. New semantic writes persist their validated kind/version on
--  the changeset, and rollback restores the item's classification from the
--  target changeset instead of leaving the current one in place.
-- ============================================================================
alter table public.changesets
  add column if not exists content_kind text not null default 'legacy';
alter table public.changesets
  add column if not exists schema_version integer;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'changesets_content_kind_check'
      and conrelid = 'public.changesets'::regclass
  ) then
    alter table public.changesets
      add constraint changesets_content_kind_check
      check (content_kind in ('legacy', 'semantic', 'interactive'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'changesets_schema_version_check'
      and conrelid = 'public.changesets'::regclass
  ) then
    alter table public.changesets
      add constraint changesets_schema_version_check
      check (schema_version is null or schema_version > 0);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'changesets_semantic_content_check'
      and conrelid = 'public.changesets'::regclass
  ) then
    alter table public.changesets
      add constraint changesets_semantic_content_check
      check (content_kind <> 'semantic' or schema_version is not null);
  end if;
end
$$;

comment on column public.changesets.content_kind is
  '0010: classification of the content at this changeset; existing rows are legacy.';
comment on column public.changesets.schema_version is
  '0010: validated semantic schema version captured with this changeset.';
