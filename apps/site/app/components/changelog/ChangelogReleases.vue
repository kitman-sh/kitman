<script setup lang="ts">
import type { Changelog } from '#shared/releases'
import { site } from '#shared/site'

const { changelog } = defineProps<{ readonly changelog: Changelog }>()
</script>

<template>
  <section class="clip">
    <div class="wrap list">
      <div class="top">
        <h2 class="display">Newest first<BallDot /></h2>
        <a href="/changelog.xml" class="button button-grey">Follow the feed</a>
      </div>
      <ChangelogRelease
        v-for="(release, index) in changelog.releases"
        :key="release.version"
        :release="release"
        :newest="index === 0"
      />
      <div class="rest">
        <a :href="`${site.repo}/tags`" class="button">All {{ changelog.versions.length }} versions<SiteIcon name="arrow" /></a>
      </div>
    </div>
  </section>
</template>

<style scoped>
.list {
  padding-block: clamp(40px, 5vw, 64px) clamp(52px, 7vw, 92px);
}

.top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px 24px;
  padding-bottom: 32px;
}

h2 {
  font-size: clamp(34px, 4vw, 52px);
  letter-spacing: -0.035em;
}

.top .button {
  min-height: 46px;
  padding-inline: 20px;
  font-size: 17px;
}

.rest {
  padding-top: 30px;
  border-top: 3px solid var(--ink);
}
</style>
