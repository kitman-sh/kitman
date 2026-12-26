-- Every OAuth client but the CLI's, which has no owner, with the tokens and consents it was given.
DELETE FROM "oauth_clients" WHERE "user_id" IS NOT NULL OR "reference_id" IS NOT NULL;
