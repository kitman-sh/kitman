<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { decisionsAtom } from '~/utils/knowledge'
import { readView } from '~/utils/kitman-atoms'
import { ownerMoveAtom } from '~/utils/owner-atoms'
import { routeTeamKey, routeTeamQuery } from '~/utils/route-team'
import RelatedWork from '~/components/RelatedWork.vue'

const props = defineProps<{ workspaceId: string; teamId?: string | undefined }>()

const decisions = useAtomValue(() => decisionsAtom(props.workspaceId)(props.teamId ?? ''))

const move = useAtomAction(ownerMoveAtom)

const view = computed(() => readView(decisions.value))

const route = useRoute()

const openDecisions = ref<ReadonlySet<string>>(new Set())

const hashDecisionId = (hash: string) =>
  hash.startsWith('#decision-') ? decodeURIComponent(hash.slice('#decision-'.length)) : undefined

watch(
  () => route.hash,
  hash => {
    const id = hashDecisionId(hash)

    if (id && !openDecisions.value.has(id)) openDecisions.value = new Set([...openDecisions.value, id])
  },
  { immediate: true }
)

const onDecisionToggle = (decisionId: string, event: Event) => {
  const details = event.currentTarget

  if (!(details instanceof HTMLDetailsElement)) return

  const next = new Set(openDecisions.value)

  if (details.open) next.add(decisionId)
  else next.delete(decisionId)

  openDecisions.value = next
}

const proposalsTab = computed(() => ({ path: '/knowledge', query: routeTeamQuery({ tab: 'proposals' }, routeTeamKey(route.query)) }))

const statusColor = { active: 'success', superseded: 'neutral', deprecated: 'warning' } as const
</script>

<template>
  <section class="kitman-knowledge-panel" aria-labelledby="knowledge-decisions-heading">
    <h2 id="knowledge-decisions-heading" class="sr-only">Decisions</h2>
    <UAlert
      v-if="move.failure.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Decision was not moved"
      :description="move.failure.value"
      role="alert"
    />
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Decisions">
      <USkeleton v-for="index in 3" :key="index" class="h-14" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Decisions could not be read"
      :description="view.message"
      role="alert"
    />
    <UEmpty
      v-else-if="view.value.items.length === 0"
      icon="i-lucide-book-open"
      title="No Decisions yet"
      description="An approved Proposal that settles how work is done records a Decision here, and agents read it in their ContextPack."
      :actions="[{ label: 'See Proposals', to: proposalsTab, icon: 'i-lucide-git-pull-request-arrow', color: 'neutral', variant: 'outline' }]"
    />
    <ul v-else class="kitman-knowledge-list" aria-label="Decisions">
      <li v-for="decision in view.value.items" :key="decision.id" :id="`decision-${decision.id}`" class="kitman-knowledge-row">
        <UIcon name="i-lucide-book-open" class="kitman-knowledge-glyph text-muted" aria-hidden="true" />
        <details
          class="kitman-knowledge-row-body"
          :open="openDecisions.has(decision.id) || undefined"
          @toggle="event => onDecisionToggle(decision.id, event)"
        >
          <summary class="kitman-knowledge-title">{{ decision.title }}</summary>
          <p class="kitman-knowledge-text">{{ decision.decision }}</p>
          <p class="kitman-knowledge-text text-muted">{{ decision.rationale }}</p>
          <RelatedWork
            v-if="openDecisions.has(decision.id)"
            :workspace-id="workspaceId"
            kind="decision"
            :id="decision.id"
            class="mt-3 border-t border-muted pt-3"
          />
        </details>
        <span class="kitman-knowledge-actions">
          <OwnerSelect
            v-if="decision.scopeType === 'workspace' || decision.scopeType === 'team'"
            :workspace-id="workspaceId"
            :owner="decision.scopeType === 'team' ? decision.scopeId : undefined"
            :label="`Owner of Decision: ${decision.title}`"
            :disabled="move.pending.value"
            @move="team => move.run({ kind: 'decision', workspaceId, id: decision.id, team })"
          />
          <UBadge :color="statusColor[decision.status]" variant="soft" :label="decision.status" />
          <CommonTimestamp class="kitman-knowledge-when" :at="decision.updatedAt" date-only />
        </span>
      </li>
    </ul>
  </section>
</template>
