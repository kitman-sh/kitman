<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { knowledgeTabs } from '~~/shared/types/route-contract'
import KnowledgeDecisions from '~/components/knowledge/KnowledgeDecisions.vue'
import KnowledgeKits from '~/components/knowledge/KnowledgeKits.vue'
import KnowledgeMemory from '~/components/knowledge/KnowledgeMemory.vue'
import KnowledgeProposals from '~/components/knowledge/KnowledgeProposals.vue'
import KnowledgeTranscripts from '~/components/knowledge/KnowledgeTranscripts.vue'
import TeamScopeSelect from '~/components/shell/TeamScopeSelect.vue'
import { knowledgeTab, proposedMemoryAtom, type KnowledgeTab } from '~/utils/knowledge'
import { readValue, readView } from '~/utils/kitman-atoms'
import { routeTeamKey, routeTeamQuery } from '~/utils/route-team'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Knowledge' })

const workspaceId = useSelectedWorkspaceId()

const routeTeam = useRouteTeam(workspaceId)

const teamId = routeTeam.teamId

const route = useRoute()

const router = useRouter()

const tab = computed({
  get: () => knowledgeTab(route.query),
  set: (value: KnowledgeTab) =>
    router.replace({
      query: routeTeamQuery(
        { tab: value === 'memory' ? undefined : value, ...(value === 'transcripts' ? { q: route.query.q } : undefined) },
        routeTeamKey(route.query)
      )
    })
})

const proposed = useAtomValue(() => proposedMemoryAtom(workspaceId.value))

const toReview = computed(() => (workspaceId.value === '' ? 0 : (readValue(readView(proposed.value))?.items.length ?? 0)))

const items = computed(() =>
  knowledgeTabs.map(item => ({
    label: item.label,
    value: item.value,
    slot: item.value,
    ...(item.value === 'memory' && toReview.value > 0
      ? { badge: { label: String(toReview.value), color: 'warning' as const, variant: 'soft' as const } }
      : undefined)
  }))
)
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div>
            <h1>Knowledge</h1>
            <p class="text-sm text-muted">What agents learn here, and where it came from.</p>
          </div>
          <TeamScopeSelect
            v-if="workspaceId"
            :teams="routeTeam.teams.value"
            :team-key="routeTeam.team.value?.key"
            :pending="routeTeam.pending.value"
            workspace-label="Workspace layer"
            @choose="routeTeam.choose"
          />
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Knowledge belongs to a workspace."
        />
        <ClientOnly v-else>
          <div v-if="routeTeam.pending.value" class="space-y-2" aria-busy="true" aria-label="Loading Knowledge">
            <USkeleton v-for="index in 3" :key="index" class="h-14" />
          </div>
          <CommonPageTabs v-else v-model="tab" label="Knowledge" :items="items" content>
            <template #memory><KnowledgeMemory :workspace-id="workspaceId" /></template>
            <template #decisions><KnowledgeDecisions :workspace-id="workspaceId" :team-id="teamId || undefined" /></template>
            <template #proposals>
              <KnowledgeProposals :workspace-id="workspaceId" :team-id="teamId || undefined" />
            </template>
            <template #kits><KnowledgeKits :workspace-id="workspaceId" :team-id="teamId || undefined" /></template>
            <template #transcripts><KnowledgeTranscripts :workspace-id="workspaceId" /></template>
          </CommonPageTabs>
          <template #fallback>
            <div class="space-y-2" aria-busy="true" aria-label="Loading Knowledge">
              <USkeleton v-for="index in 3" :key="index" class="h-14" />
            </div>
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
