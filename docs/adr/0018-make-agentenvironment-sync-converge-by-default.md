# Make AgentEnvironment Sync Converge By Default

Human-run `kitman sync --harness <id>` will apply normal trusted materialization and harness configuration by default rather than requiring a separate apply or install flag. Preview remains available with `--preview`. Sync fails only for operations that cannot be done safely, such as unusual write targets or invalid URL hashes; trust prompts and review gates are user opt-ins ([0069](0069-default-to-the-frictionless-setup.md)).
