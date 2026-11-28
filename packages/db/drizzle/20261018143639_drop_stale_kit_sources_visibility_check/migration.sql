-- Left by 20260703153939 and never dropped: it rejects the 'workspace' and 'organization' visibilities Kit Sources use,
-- so seeding a new Workspace's engineering Kits failed.
ALTER TABLE "kit_sources" DROP CONSTRAINT IF EXISTS "kit_sources_visibility_check";
