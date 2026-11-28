# Implement All SkillSource Materializers In First Sync Version

The first Kitman AgentEnvironment sync version for Kit toggling will support all declared SkillSource kinds rather than shipping only a `skills.sh` slice. This keeps the user experience coherent across Kits from day one: `kitman sync --harness <id>` should converge the selected harness for Kitman-authored, `skills.sh`, git, package, URL-plus-hash, and local path skills.

External sources materialize without a first-use prompt; a user may opt into review or approval gates ([0069](0069-default-to-the-frictionless-setup.md)). URL sources require `sha256`. Package and git sources follow the version the user chose, latest or pinned.
