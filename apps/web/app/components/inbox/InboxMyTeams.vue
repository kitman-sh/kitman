<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { MyTeamsCard } from '@kitman/core'
import { myTeamsAtom } from '~/utils/inbox-atoms'
import { cardRunStatus } from '~/utils/inbox-view'
import { readValue, readView } from '~/utils/kitman-atoms'
import { listedFailure } from '~/utils/run-list'
import { stepLabel } from '~/utils/run-page'
import { alignmentColor, alignmentLabel, runWaitingLine } from '~/utils/run-timeline'

const props = defineProps<{ workspaceId: string; userId: string }>()

const sections = [
  { key: 'needsYou', title: 'Needs you' },
  { key: 'waitingOnYou', title: 'Waiting on you' },
  { key: 'working', title: 'Working' },
  { key: 'finished', title: 'Finished' }
] as const

const teams = useAtomValue(() => myTeamsAtom(props.workspaceId)(props.userId))

const view = computed(() => readView(teams.value))

const cards = computed(() => readValue(view.value))

const registry = injectRegistry()

const refresh = () => registry.refresh(myTeamsAtom(props.workspaceId)(props.userId))

const closing = ref<string>()

const shownSections = computed(() => sections.filter(section => (cards.value?.[section.key].length ?? 0) > 0))

const cardTitle = (card: MyTeamsCard) => card.task?.title ?? (card.runs[0] ? `Run of ${stepLabel(card.runs[0].loopId)}` : 'Run')

const sameText = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase()
</script>

<template>
  <div>
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading My Teams">
      <USkeleton v-for="index in 4" :key="index" class="h-24" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="My Teams could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
    />
    <div v-else class="kitman-my-teams-sections">
      <p v-if="shownSections.length === 0" class="kitman-my-teams-empty">
        Nothing in your Teams needs you or is moving.
      </p>
      <section v-for="section in shownSections" :key="section.key" class="kitman-my-teams-section">
        <h2>
          {{ section.title }}
          <UBadge color="neutral" variant="soft" :label="String(cards?.[section.key].length ?? 0)" />
        </h2>
        <article v-for="card in cards?.[section.key] ?? []" :key="card.id" class="kitman-my-teams-card">
          <div class="kitman-my-teams-card-heading">
            <ULink v-if="card.task" :to="`/work/tasks/${encodeURIComponent(card.task.key)}`" :title="card.task.team.name">
              {{ card.task.key }}
            </ULink>
            <strong>{{ cardTitle(card) }}</strong>
            <UBadge v-if="card.task" color="neutral" variant="outline" :label="card.task.state.name" />
          </div>
          <ul class="kitman-my-teams-card-runs">
            <li v-for="run in card.runs" :key="run.id">
              <ULink :to="`/runs/${run.id}`">{{ stepLabel(run.loopId) }}</ULink>
              <RunsRunStatusPill :status="cardRunStatus(card, run)" />
              <UBadge v-if="run.closure" color="neutral" variant="soft" :label="`closed ${run.closure.kind}`" />
              <UBadge v-if="run.alignment" :color="alignmentColor[run.alignment.verdict]" variant="soft" :label="alignmentLabel[run.alignment.verdict]" />
              <span v-if="run.alignment?.verdict === 'not_aligned'">{{ run.alignment.reasons.join('; ') }}</span>
              <span v-for="waiting in run.waiting ?? []" :key="`${waiting.kind}:${waiting.name}`">
                {{ runWaitingLine(waiting) }}
              </span>
              <span v-if="run.failureSummary && !sameText(listedFailure(run.failureSummary), cardRunStatus(card, run).label)">
                {{ listedFailure(run.failureSummary) }}
              </span>
            </li>
          </ul>
          <p v-for="question in card.questions" :key="question.id">
            <ULink :to="`/runs/${question.runId}`">Answer: {{ question.prompt }}</ULink>
          </p>
          <p v-for="changeRequest in card.changeRequests" :key="changeRequest.id">
            <ULink :to="changeRequest.url" target="_blank">Review {{ changeRequest.title }}</ULink>
          </p>
          <p v-for="proposal in card.proposals" :key="proposal.id">
            <ULink to="/knowledge?tab=proposals">Decide: {{ proposal.title }}</ULink>
          </p>
          <div class="kitman-my-teams-card-flags">
            <CommonTimestamp :at="card.updatedAt" />
            <UButton v-if="card.runs[0]" label="Close" icon="i-lucide-circle-check" size="xs" color="neutral" variant="ghost" @click="closing = card.runs[0]?.id" />
          </div>
        </article>
      </section>
    </div>
    <RunsRunCloseModal
      v-if="closing"
      :open="closing !== undefined"
      :run-id="closing"
      @update:open="open => { if (!open) closing = undefined }"
      @closed="refresh()"
    />
  </div>
</template>
