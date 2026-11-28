-- The shipped Loops Package is published to npm as @kitman-sh/loops, and its Kitman Package name comes from its
-- package.json. The release deploys it by name, so the shipped row keeps its Versions and resources under the new name.
UPDATE "packages" SET "name" = '@kitman-sh/loops'
WHERE "workspace_id" IS NULL AND "name" = '@kitman/loops'
  AND NOT EXISTS (SELECT 1 FROM "packages" WHERE "workspace_id" IS NULL AND "name" = '@kitman-sh/loops');
