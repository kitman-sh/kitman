<script setup lang="ts">
import type { PmAction } from '@kitman-sh/sdk/effect'
import { useAtomValue } from '@effect/atom-vue'
import { readValue } from '~/utils/kitman-atoms'
import {
  pmActionsPageAtom,
  pmActionWords,
  pmInterruptionsWords,
  pmShowAtom,
  pmShowKey,
  pmSpendLines,
  type PmSubjectRef
} from '~/utils/pm'

const props = defineProps<PmSubjectRef>()

const shown = useAtomValue(() => pmShowAtom(pmShowKey(props)))

const view = useReadViewForgettingRefused(() => shown.value)

const pm = computed(() => readValue(view.value))

const spend = computed(() => (pm.value === undefined ? undefined : pmSpendLines(pm.value.spend)))

const older = ref<PmAction[]>([])

const olderCursor = ref<string | undefined>()

watch(pm, () => {
  older.value = []
  olderCursor.value = undefined
})

const more = useAtomAction(pmActionsPageAtom)

const actions = computed(() =>
  [...(pm.value?.actions.items ?? []), ...older.value].map(action => ({ ...action, words: pmActionWords(action) }))
)

const cursor = computed(() => (older.value.length === 0 ? pm.value?.actions.nextCursor : olderCursor.value))

async function showOlder() {
  if (cursor.value === undefined) return

  if (await more.run({ ...props, cursor: cursor.value })) {
    older.value = [...older.value, ...(more.value.value?.actions.items ?? [])]
    olderCursor.value = more.value.value?.actions.nextCursor
  }
}
</script>

<template>
  <section class="space-y-3" aria-labelledby="pm-panel">
    <h2 id="pm-panel" class="kitman-section-title">PM</h2>
    <div v-if="view.state === 'loading'" aria-busy="true" aria-label="Loading the PM"><USkeleton class="h-10" /></div>
    <p v-else-if="view.state === 'failed'" class="text-sm text-error" role="alert">{{ view.message }}</p>
    <template v-else-if="pm && spend">
      <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt class="text-muted">State</dt>
        <dd>{{ pm.state }}<span v-if="pm.runId" class="text-muted"> · Run {{ pm.runId }}</span></dd>
        <dt class="text-muted">Spend</dt>
        <dd class="tabular-nums">{{ spend.total }}</dd>
        <dt class="text-muted">Tasks released while a PM was on</dt>
        <dd class="tabular-nums">{{ spend.released }}</dd>
        <dt class="text-muted">Per released Task</dt>
        <dd class="tabular-nums">{{ spend.perTask }}</dd>
        <template v-if="pm.interruptions">
          <dt class="text-muted">PM interruptions</dt>
          <dd class="tabular-nums">{{ pmInterruptionsWords(pm.interruptions) }}</dd>
        </template>
      </dl>
      <div v-if="pm.undrivenMissions?.length" class="text-sm" role="status">
        <p class="font-medium text-warning">Active Missions with no running PM</p>
        <ul>
          <li v-for="mission in pm.undrivenMissions" :key="mission.missionId">
            {{ mission.name }}
            <span class="text-muted">
              since <time :datetime="mission.since" class="tabular-nums">{{ mission.since }}</time>
            </span>
          </li>
        </ul>
      </div>
      <p v-if="actions.length === 0" class="text-sm text-muted">No actions yet</p>
      <ol v-else class="space-y-1 text-sm" aria-label="PM actions, newest first">
        <li v-for="action in actions" :key="`${action.runId}:${action.at}:${action.kind}:${action.subject.id}`">
          <time :datetime="action.at" class="text-muted tabular-nums">{{ action.at }}</time>
          {{ ' '
          }}<template v-for="(part, index) in action.words.line" :key="index"
            ><NuxtLink v-if="part.to" class="text-link hover:underline" :to="part.to">{{ part.text }}</NuxtLink
            ><template v-else>{{ part.text }}</template></template
          >
          <p v-if="action.words.said" class="ps-4 text-muted">{{ action.words.said }}</p>
          <details v-if="action.words.details.length > 0" class="ps-4 text-muted">
            <summary>Details</summary>
            <p v-for="detail in action.words.details" :key="detail">{{ detail }}</p>
          </details>
          <p v-if="action.failure?.runId || action.failure?.summary" class="ps-4 text-muted">
            Original failure:
            <NuxtLink
              v-if="action.failure.runId"
              class="text-link hover:underline"
              :to="`/runs/${action.failure.runId}`"
              >Child Run {{ action.failure.runId }}</NuxtLink
            ><template v-if="action.failure.runId && action.failure.summary">: </template>{{ action.failure.summary }}
          </p>
        </li>
      </ol>
      <UButton
        v-if="cursor"
        size="sm"
        color="neutral"
        variant="outline"
        :loading="more.pending.value"
        @click="showOlder"
      >
        Show older actions
      </UButton>
      <p v-if="more.failure.value" class="text-sm text-error" role="alert">{{ more.failure.value }}</p>
    </template>
  </section>
</template>
