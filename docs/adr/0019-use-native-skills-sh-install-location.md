# Use Native skills.sh Install Location

For `skills.sh` SkillSources, Kitman sync will use the `bunx skills` CLI as the source inventory and installer, placing missing active skills in the normal skills.sh-managed location instead of copying them through a Kitman cache first. Kitman uses harness visibility config to hide inactive managed skills, and disabling a Kit never uninstalls or deletes skills.sh-installed skills.
