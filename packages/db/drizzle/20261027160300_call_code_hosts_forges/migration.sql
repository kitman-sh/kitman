UPDATE "integrations"
SET "settings_json" = jsonb_set(
  "settings_json",
  '{tls,customCaRef}',
  to_jsonb('KITMAN_FORGE_CA_' || substr("settings_json"->'tls'->>'customCaRef', length('KITMAN_CODE_HOST_CA_') + 1))
)
WHERE "settings_json"->'tls'->>'customCaRef' LIKE 'KITMAN\_CODE\_HOST\_CA\_%';
