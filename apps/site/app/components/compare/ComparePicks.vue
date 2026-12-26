<script setup lang="ts">
import type { Claim, Ours } from '#shared/compare'

const { theirTitle, theirs, ourTitle, ours } = defineProps<{
  readonly theirTitle: string
  readonly theirs: readonly Claim[]
  readonly ourTitle: string
  readonly ours: readonly Ours[]
}>()
</script>

<template>
  <section>
    <div class="wrap section">
      <div class="pick butter">
        <h2 class="display">{{ theirTitle }}<BallDot /></h2>
        <ul class="quiet-list">
          <li v-for="{ text, source, from } in theirs" :key="text">
            <SiteIcon name="check" /><span>{{ text }} <a :href="source">{{ from }}</a></span>
          </li>
        </ul>
      </div>
      <div class="pick ink on-ink">
        <h2 class="display">{{ ourTitle }}<BallDot /></h2>
        <ul class="quiet-list">
          <li v-for="{ text, to } in ours" :key="text">
            <SiteIcon name="check" /><NuxtLink :to="to">{{ text }}</NuxtLink>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
.wrap {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr));
  gap: 18px;
}

.pick {
  padding: clamp(28px, 4vw, 52px);
  border-radius: clamp(28px, 3vw, 40px);
}

.butter {
  background: var(--butter);
}

.ink {
  background: var(--ink);
  color: var(--white);
}

h2 {
  font-size: clamp(38px, 4.4vw, 60px);
}

ul {
  display: grid;
  gap: 16px;
  margin-top: clamp(24px, 3vw, 36px);
}

li {
  display: flex;
  gap: 14px;
  font-size: 20px;
  font-weight: 500;
  line-height: 1.4;
}

.icon {
  flex: none;
  margin-top: 4px;
}

.ink .icon {
  color: var(--mint);
}

a {
  color: inherit;
}

.butter a {
  font-size: 16px;
  white-space: nowrap;
}

.ink a {
  text-decoration: none;
}

.ink a:hover {
  text-decoration: underline;
}
</style>
