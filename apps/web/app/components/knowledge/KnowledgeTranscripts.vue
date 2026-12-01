<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import * as RuntimeType from '@kitman/core/runtime-type'
import { transcriptResults, transcriptSearchAtom } from '~/utils/knowledge'
import { readView } from '~/utils/kitman-atoms'

const props = defineProps<{ workspaceId: string }>()

const route = useRoute()

const router = useRouter()

const asked = computed(() => (RuntimeType.isString(route.query.q) ? route.query.q.trim() : ''))

const words = ref(asked.value)

watch(asked, value => (words.value = value))

const search = () => router.replace({ query: { ...route.query, q: words.value.trim() || undefined } })

const clearSearch = () => router.replace({ query: { ...route.query, q: undefined } })

const found = useAtomValue(() => transcriptSearchAtom(props.workspaceId)(asked.value))

const view = computed(() => (asked.value === '' ? undefined : readView(found.value)))

const results = computed(() =>
  view.value?.state === 'ready' || view.value?.state === 'stale'
    ? transcriptResults(view.value.value, asked.value)
    : undefined
)
</script>

<template>
  <section class="kitman-knowledge-panel" aria-labelledby="knowledge-transcripts-heading">
    <h2 id="knowledge-transcripts-heading" class="sr-only">Transcripts</h2>
    <form class="kitman-knowledge-search" role="search" @submit.prevent="search">
      <label for="transcript-search" class="sr-only">Search Transcripts</label>
      <UInput
        id="transcript-search"
        v-model="words"
        type="search"
        icon="i-lucide-search"
        placeholder="Search what agents said and did"
        maxlength="200"
        class="grow"
      />
      <UButton type="submit" label="Search" color="neutral" variant="outline" :disabled="!words.trim()" :title="!words.trim() ? 'Type what to search for first' : undefined" />
    </form>
    <p class="sr-only" role="status" aria-live="polite">{{ results?.announcement ?? '' }}</p>
    <p v-if="view === undefined" class="text-sm text-muted">
      Search the Transcripts of the Runs you can read. Each result opens its Run where the words were said.
    </p>
    <div v-else-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Searching Transcripts">
      <USkeleton v-for="index in 3" :key="index" class="h-14" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Transcripts could not be searched"
      :description="view.message"
      role="alert"
    />
    <template v-else-if="results">
      <UEmpty
        v-if="results.rows.length === 0"
        icon="i-lucide-search-x"
        title="No Transcripts match"
        :description="`${results.announcement} Transcripts of Runs whose repositories you cannot read are never searched.`"
        :actions="[{ label: 'Clear search', icon: 'i-lucide-x', color: 'neutral', variant: 'outline', onClick: clearSearch }]"
      />
      <template v-else>
        <p class="text-sm text-muted" aria-hidden="true">{{ results.announcement }}</p>
        <ul class="kitman-knowledge-list" aria-label="Matching Transcripts">
          <li v-for="row in results.rows" :key="row.key" class="kitman-knowledge-row is-link">
            <UIcon name="i-lucide-square-terminal" class="kitman-knowledge-glyph text-muted" aria-hidden="true" />
            <div class="kitman-knowledge-row-body">
              <NuxtLink :to="row.to" class="kitman-plan-row-link kitman-knowledge-title">{{ row.title }}</NuxtLink>
              <p class="kitman-knowledge-text">
                <template v-for="(part, index) in row.excerpt" :key="index">
                  <mark v-if="part.match">{{ part.text }}</mark><template v-else>{{ part.text }}</template>
                </template>
              </p>
              <p class="kitman-knowledge-meta">
                <span v-if="row.task">{{ row.task }}</span>
                <span v-for="fact in row.facts" :key="fact">{{ fact }}</span>
              </p>
            </div>
            <CommonTimestamp class="kitman-knowledge-when" :at="row.ranAt" />
          </li>
        </ul>
      </template>
    </template>
  </section>
</template>
