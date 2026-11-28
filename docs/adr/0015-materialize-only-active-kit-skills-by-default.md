# Sync Materializes Active Kit Skills By Default

Kitman sync will materialize missing Agent skills from Kits that are active for the selected harness by default. Plain `kitman sync --harness <id>` should converge the harness for the user's enabled Kitman context without requiring an extra install flag; disabled Kit skills remain uninstalled or cached-but-hidden unless the user explicitly requests prefetching.
