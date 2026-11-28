/**
 * Keyring keys for contract tests that seal Secrets. Rotation re-wraps every Secret in the shared test database, so
 * each such test seals under one of these: the rotation test under `oldTestKey`, every other under `newTestKey`.
 */
export const oldTestKey = 'contract-old:e4BG2zVoqi+eZYAKrq1falLntUryqQqNS/1zaeNw2AQ='

export const newTestKey = 'contract-new:kM2B6qj2Kf1h34TM4LnWpcTD6h6aeG5aVUG3mq6BYM8='
