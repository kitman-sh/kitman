<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { knowledgeProposalsAtom } from '~/utils/knowledge'
import { readView } from '~/utils/kitman-atoms'

const props = defineProps<{ workspaceId: string; teamId?: string }>()

const proposals = useAtomValue(() => knowledgeProposalsAtom(props.workspaceId)(props.teamId ?? ''))

const view = computed(() => readView(proposals.value))

const riskColor = { low: 'neutral', medium: 'warning', high: 'error' } as const
</script>

<template>
  <section class="kitman-knowledge-panel" aria-labelledby="knowledge-proposals-heading">
    <h2 id="knowledge-proposals-heading" class="sr-only">Proposals</h2>
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Proposals">
      <USkeleton v-for="index in 3" :key="index" class="h-14" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Proposals could not be read"
      :description="view.message"
      role="alert"
    />
    <UEmpty
      v-else-if="view.value.items.length === 0"
      icon="i-lucide-git-pull-request-arrow"
      title="No Proposals"
      description="When an agent or a person proposes a change to how agents work here, it waits in your Inbox to be decided and is kept here."
      :actions="[{ label: 'Open the Inbox', to: '/inbox', icon: 'i-lucide-inbox', color: 'neutral', variant: 'outline' }]"
    />
    <ul v-else class="kitman-knowledge-list" aria-label="Proposals">
      <li v-for="proposal in view.value.items" :key="proposal.id" class="kitman-knowledge-row">
        <UIcon name="i-lucide-git-pull-request-arrow" class="kitman-knowledge-glyph text-muted" aria-hidden="true" />
        <div class="kitman-knowledge-row-body">
          <p class="kitman-knowledge-title">{{ proposal.title }}</p>
          <p class="kitman-knowledge-text text-muted">{{ proposal.summary }}</p>
        </div>
        <span class="kitman-knowledge-actions">
          <UBadge :color="riskColor[proposal.riskLevel]" variant="soft" :label="`${proposal.riskLevel} risk`" />
          <UBadge color="neutral" variant="outline" :label="proposal.status.replaceAll('_', ' ')" />
          <CommonTimestamp class="kitman-knowledge-when" :at="proposal.createdAt" date-only />
        </span>
      </li>
    </ul>
  </section>
</template>
