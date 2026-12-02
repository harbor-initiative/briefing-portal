-- The one-time setup runs through the auth_runtime pool so it can create the
-- owner and settings without an owner session. It now persists the exact-email
-- allowlist alongside the domain allowlist; include that public setting key in
-- the auth-runtime write policy. Owner writes remain covered by
-- settings_owner_all.
alter policy settings_auth_runtime_write on public.instance_settings
  using (
    key = any (array[
      'allowed_email_domain',
      'allowed_emails',
      'import_allow',
      'import_deny',
      'brand',
      'material',
      'content_origin',
      'share_defaults'
    ]::text[])
  )
  with check (
    key = any (array[
      'allowed_email_domain',
      'allowed_emails',
      'import_allow',
      'import_deny',
      'brand',
      'material',
      'content_origin',
      'share_defaults'
    ]::text[])
  );
