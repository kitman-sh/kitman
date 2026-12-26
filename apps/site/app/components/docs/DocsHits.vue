<script setup lang="ts">
import type { DocsHit } from '~/composables/useDocsSearch'

const { hits, lost } = defineProps<{ readonly hits: readonly DocsHit[]; readonly lost: boolean }>()

const chosen = defineModel<number>('chosen', { required: true })

const emit = defineEmits<{ go: [hit: DocsHit] }>()
</script>

<template>
  <ul class="quiet-list" aria-live="polite">
    <li v-for="(hit, index) in hits" :key="hit.to">
      <a :href="hit.to" :class="{ chosen: index === chosen }" @click.prevent="emit('go', hit)" @pointermove="chosen = index">
        <b>{{ hit.title }}</b><em>{{ hit.part }}</em>
        <span>{{ hit.text }}</span>
      </a>
    </li>
    <li v-if="lost" class="lost">Lost the scent. Try fewer words.</li>
  </ul>
</template>

<style scoped>
ul {
  display: grid;
  gap: 2px;
}

a {
  display: grid;
  grid-template-columns: 1fr auto;
  align-items: baseline;
  gap: 2px 16px;
  padding: 11px 18px;
  border-radius: 16px;
  color: var(--ink);
  text-align: left;
  text-decoration: none;
}

.chosen {
  background: var(--mist);
}

b {
  min-width: 0;
  overflow: hidden;
  font-family: var(--display);
  font-size: 19px;
  font-weight: 700;
  text-overflow: ellipsis;
}

em {
  color: var(--slate);
  font-size: 14px;
  font-style: normal;
  font-weight: 600;
}

span {
  display: -webkit-box;
  grid-column: 1 / -1;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  color: var(--slate);
  font-size: 15px;
  line-height: 1.4;
}

.lost {
  padding: 16px 18px;
  font-size: 18px;
  font-weight: 600;
}
</style>
