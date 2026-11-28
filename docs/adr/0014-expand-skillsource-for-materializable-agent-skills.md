# Expand SkillSource For Materializable Agent Skills

Kitman will model materializable Agent skill sources directly on `SkillSource`, including Kitman-authored content, `skills.sh`, git, package, URL-plus-hash, and local path sources. External skill sources should not have to become imported `KitSource` records before a Kit can include them, because kit toggling and harness sync need to reason about the source of each skill independently from the provenance of the Kit that references it.
