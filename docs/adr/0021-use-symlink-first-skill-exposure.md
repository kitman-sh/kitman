# Use Symlink-First Skill Exposure

Kitman-managed SkillSources other than `skills.sh` will materialize into a Kitman-owned cache and expose skills to harness-visible folders with symlinks by default. Copying is a fallback only when the harness or platform cannot use symlinks, preserving cache ownership, provenance, and safe cleanup while avoiding stale duplicated skill folders.
