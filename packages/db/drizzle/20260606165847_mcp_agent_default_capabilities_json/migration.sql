UPDATE "agent_hosts"
SET "default_capabilities" = (
  SELECT jsonb_agg(split.capability ORDER BY split.ordinality)::text
  FROM regexp_split_to_table(btrim("agent_hosts"."default_capabilities"), '[[:space:]]+') WITH ORDINALITY AS split(capability, ordinality)
)
WHERE "default_capabilities" IS NOT NULL
  AND btrim("default_capabilities") <> ''
  AND left(btrim("default_capabilities"), 1) NOT IN ('[', '"');
