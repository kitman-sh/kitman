<script setup lang="ts">
import type { DocsHit } from '~/composables/useDocsSearch'

const { hits, lost, list } = defineProps<{
  readonly hits: readonly DocsHit[]
  readonly lost: boolean
  /** From useDocsSearch. */
  readonly list: string
}>()

const chosen = defineModel<number>('chosen', { required: true })

const emit = defineEmits<{ go: [hit: DocsHit] }>()
</script>

<template>
  <div>
    <ul v-if="hits.length > 0" :id="list" class="quiet-list" role="listbox" aria-label="Found in the docs">
      <li v-for="(hit, index) in hits" :key="hit.to" role="presentation">
        <a
          :id="`${list}-${index}`"
          :href="hit.to"
          role="option"
          tabindex="-1"
          :aria-selected="index === chosen"
          @click.prevent="emit('go', hit)"
          @pointermove="chosen = index"
        >
          <b>{{ hit.title }}</b><em>{{ hit.part }}</em>
          <span>{{ hit.text }}</span>
        </a>
      </li>
    </ul>
    <p :class="lost ? 'lost' : 'sr-only'" role="status">
      {{ lost ? 'Lost the scent. Try fewer words.' : hits.length > 0 ? `${hits.length} found` : '' }}
    </p>
  </div>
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

[aria-selected='true'] {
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
