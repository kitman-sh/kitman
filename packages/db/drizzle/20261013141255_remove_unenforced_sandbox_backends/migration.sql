UPDATE "runners" SET "capabilities_json" = "capabilities_json" #- '{runs,codemode}' #- '{runs,agentRuntimeKinds}'
WHERE "capabilities_json" ? 'runs';--> statement-breakpoint
UPDATE "runners" SET "capabilities_json" = jsonb_set("capabilities_json", '{executionBackends}', COALESCE((
  SELECT jsonb_agg(item.value ORDER BY item.ordinality) FROM jsonb_array_elements("capabilities_json" #> '{executionBackends}') WITH ORDINALITY AS item(value, ordinality)
  WHERE item.value #>> '{}' NOT IN ('just-bash', 'secure-exec', 'k8s-agent-sandbox', 'trusted_runner_profile')
), '[]'::jsonb))
WHERE jsonb_typeof("capabilities_json" #> '{executionBackends}') = 'array';--> statement-breakpoint
UPDATE "runners" SET "capabilities_json" = jsonb_set("capabilities_json", '{sandboxBackends}', COALESCE((
  SELECT jsonb_agg(item.value ORDER BY item.ordinality) FROM jsonb_array_elements("capabilities_json" #> '{sandboxBackends}') WITH ORDINALITY AS item(value, ordinality)
  WHERE item.value #>> '{}' NOT IN ('just-bash', 'secure-exec', 'k8s-agent-sandbox', 'trusted_runner_profile')
), '[]'::jsonb))
WHERE jsonb_typeof("capabilities_json" #> '{sandboxBackends}') = 'array';--> statement-breakpoint
UPDATE "runners" SET "capabilities_json" = jsonb_set("capabilities_json", '{runs,executionBackends}', COALESCE((
  SELECT jsonb_agg(item.value ORDER BY item.ordinality) FROM jsonb_array_elements("capabilities_json" #> '{runs,executionBackends}') WITH ORDINALITY AS item(value, ordinality)
  WHERE item.value #>> '{}' NOT IN ('just-bash', 'secure-exec', 'k8s-agent-sandbox', 'trusted_runner_profile')
), '[]'::jsonb))
WHERE jsonb_typeof("capabilities_json" #> '{runs,executionBackends}') = 'array';--> statement-breakpoint
UPDATE "runners" SET "capabilities_json" = jsonb_set("capabilities_json", '{runs,sandboxBackends}', COALESCE((
  SELECT jsonb_agg(item.value ORDER BY item.ordinality) FROM jsonb_array_elements("capabilities_json" #> '{runs,sandboxBackends}') WITH ORDINALITY AS item(value, ordinality)
  WHERE item.value #>> '{}' NOT IN ('just-bash', 'secure-exec', 'k8s-agent-sandbox', 'trusted_runner_profile')
), '[]'::jsonb))
WHERE jsonb_typeof("capabilities_json" #> '{runs,sandboxBackends}') = 'array';--> statement-breakpoint
UPDATE "runners" SET "capabilities_json" = jsonb_set("capabilities_json", '{runs,stepKinds}', COALESCE((
  SELECT jsonb_agg(item.value ORDER BY item.ordinality) FROM jsonb_array_elements("capabilities_json" #> '{runs,stepKinds}') WITH ORDINALITY AS item(value, ordinality)
  WHERE item.value #>> '{}' <> 'codemode'
), '[]'::jsonb))
WHERE jsonb_typeof("capabilities_json" #> '{runs,stepKinds}') = 'array';--> statement-breakpoint
UPDATE "runners" SET "capabilities_json" = jsonb_set("capabilities_json", '{sandboxCapabilities}', COALESCE((
  SELECT jsonb_agg(item.value ORDER BY item.ordinality) FROM jsonb_array_elements("capabilities_json" #> '{sandboxCapabilities}') WITH ORDINALITY AS item(value, ordinality)
  WHERE item.value ->> 'implementation' NOT IN ('just-bash', 'secure-exec', 'k8s-agent-sandbox', 'trusted_runner_profile')
), '[]'::jsonb))
WHERE jsonb_typeof("capabilities_json" #> '{sandboxCapabilities}') = 'array';
