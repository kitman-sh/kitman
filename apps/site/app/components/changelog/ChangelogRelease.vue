<script setup lang="ts">
import { MarkdownDocument } from '@comark/vue'
import { dayText, type Release } from '#shared/releases'
import { site } from '#shared/site'

const { release, newest = false } = defineProps<{ readonly release: Release; readonly newest?: boolean }>()
</script>

<template>
  <article :id="release.version" :aria-label="`Version ${release.version}`">
    <div class="when">
      <a class="display" :href="`#${release.version}`" :aria-label="`Link to version ${release.version}`">
        <template v-for="(part, index) in release.version.split('.')" :key="index"><i v-if="index > 0" />{{ part }}</template>
      </a>
      <time :datetime="release.day">{{ dayText(release.day) }}</time>
    </div>
    <div class="what">
      <div v-if="newest" class="race" aria-hidden="true">
        <i v-for="top in [46, 92, 124]" :key="top" :style="{ top: `${top}px`, animationDelay: `-${top / 200}s` }" />
        <div class="runner"><KitmanDog class="wag" night /></div>
      </div>
      <h3>{{ release.title }}</h3>
      <ul v-if="release.highlights.length > 0" class="quiet-list">
        <li v-for="highlight in release.highlights" :key="highlight">
          <span>
            <template v-for="(part, index) in highlight.split('`')" :key="index"><code v-if="index % 2 === 1">{{ part }}</code><template v-else>{{ part }}</template></template>
          </span>
        </li>
      </ul>
      <details>
        <summary><span>All of it</span><SiteIcon name="chevron" :size="16" /></summary>
        <MarkdownDocument class="notes" :value="{ nodes: release.notes }" />
        <a :href="`${site.repo}/releases/tag/${release.version}`" class="more">On GitHub<SiteIcon name="arrow" /></a>
      </details>
    </div>
  </article>
</template>

<style scoped>
article {
  display: flex;
  flex-wrap: wrap;
  gap: 14px 40px;
  padding-block: 38px;
  border-top: 3px solid var(--ink);
}

.when {
  display: flex;
  flex: 0 0 210px;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
}

.when a {
  color: var(--ink);
  font-size: 44px;
  line-height: 1;
  letter-spacing: -0.04em;
  text-decoration: none;
}

.when i {
  display: inline-block;
  width: 0.2em;
  height: 0.2em;
  margin-inline: 0.05em;
  border-radius: 50%;
  background: var(--ball);
}

.when a:hover i {
  animation: jump 0.4s var(--bounce);
}

@keyframes jump {
  50% {
    transform: translateY(-14px);
  }
}

time {
  font-size: 17px;
  font-weight: 500;
}

.what {
  display: flex;
  flex: 1 1 480px;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.race {
  position: relative;
  height: 190px;
  overflow: hidden;
  border-radius: 26px;
  background: var(--ink);
}

.race::before {
  position: absolute;
  inset: auto 0 0;
  height: 30px;
  background: var(--leaf);
  content: '';
}

.race > i {
  position: absolute;
  left: 62%;
  width: 24%;
  max-width: 200px;
  height: 7px;
  border-radius: 4px;
  background: var(--mint);
  animation: dash 0.75s linear infinite;
}

@keyframes dash {
  from {
    transform: translateX(320px);
  }

  to {
    transform: translateX(-900px);
  }
}

.runner {
  position: absolute;
  bottom: 20px;
  left: 16%;
  width: 150px;
  transform-origin: 50% 100%;
  animation: race 0.36s ease-in-out infinite alternate;
}

@keyframes race {
  from {
    transform: scale(1.05, 0.93);
  }

  to {
    transform: translateY(-14px) scale(0.97, 1.04) rotate(4deg);
  }
}

h3 {
  font-family: var(--display);
  font-size: clamp(26px, 2.5vw, 34px);
  font-weight: 800;
  line-height: 1.06;
  letter-spacing: -0.03em;
  text-wrap: balance;
}

ul {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

li {
  position: relative;
  padding-left: 28px;
  font-size: 19px;
  font-weight: 500;
  line-height: 1.4;
  text-wrap: pretty;
}

li::before {
  position: absolute;
  top: 0.48em;
  left: 2px;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--ball);
  content: '';
}

code,
.notes :deep(code) {
  padding: 2px 6px;
  border-radius: 7px;
  background: var(--grey);
  font: 600 0.84em var(--code);
  overflow-wrap: anywhere;
}

summary {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  font-family: var(--display);
  font-size: 19px;
  font-weight: 700;
  cursor: pointer;
  list-style: none;
}

summary::-webkit-details-marker {
  display: none;
}

summary span {
  text-decoration: underline;
  text-underline-offset: 5px;
}

summary:hover span {
  text-decoration-thickness: 3px;
}

summary .icon {
  transition: transform 0.2s var(--bounce);
}

[open] summary .icon {
  transform: rotate(90deg);
}

.notes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  margin-block: 8px 12px;
  padding: clamp(20px, 2.6vw, 32px);
  border-radius: 26px;
  background: var(--mist);
  font-size: 17px;
  overflow-wrap: break-word;
}

.notes :deep(h3),
.notes :deep(h4) {
  margin-top: 14px;
  font-family: var(--display);
  font-size: 24px;
  font-weight: 800;
  line-height: 1.15;
  letter-spacing: -0.015em;
}

.notes :deep(h4) {
  font-size: 20px;
}

.notes :deep(ul),
.notes :deep(ol) {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  padding-left: 22px;
}

.notes :deep(li::marker) {
  color: var(--ball);
}

.notes :deep(code) {
  background: var(--white);
}

.notes :deep(pre),
.notes :deep(table) {
  display: block;
  overflow-x: auto;
}

.notes :deep(pre) {
  padding: 14px 18px;
  border-radius: 14px;
  background: var(--ink);
  color: var(--white);
}

.notes :deep(pre code) {
  padding: 0;
  background: none;
}

.notes :deep(th),
.notes :deep(td) {
  padding: 6px 18px 6px 0;
  text-align: left;
}

@media (max-width: 760px) {
  .when {
    flex-basis: 100%;
  }

  .what {
    flex-basis: 100%;
  }
}
</style>
