<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { ownerKitsAtom } from '~/utils/knowledge'
import { readView } from '~/utils/kitman-atoms'

const props = defineProps<{ workspaceId: string; teamId?: string | undefined }>()

const kits = useAtomValue(() => ownerKitsAtom(props.workspaceId)(props.teamId ?? ''))

const view = computed(() => readView(kits.value))
</script>

<template>
  <section class="kitman-knowledge-panel" aria-labelledby="knowledge-kits-heading">
    <h2 id="knowledge-kits-heading" class="sr-only">Kits</h2>
    <div v-if="view.state === 'loading'" class="kitman-knowledge-tiles" aria-busy="true" aria-label="Loading Kits">
      <USkeleton v-for="index in 3" :key="index" class="h-28" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Kits could not be read"
      :description="view.message"
      role="alert"
    />
    <UEmpty
      v-else-if="view.value.kits.length === 0"
      icon="i-lucide-layers"
      title="No Kits yet"
      description="Add a Kit from the Marketplace. Its setup reaches every agent of the Owner it is added to."
      :actions="[{ label: 'Open the Marketplace', to: '/marketplace', color: 'neutral', variant: 'outline' }]"
    />
    <template v-else>
      <ul class="kitman-knowledge-tiles" aria-label="Kits">
        <li v-for="kit in view.value.kits" :key="kit.name" class="kitman-knowledge-tile">
          <span class="kitman-knowledge-title">{{ kit.name }}</span> <span class="text-muted">{{ kit.version }}</span> <UBadge color="neutral" variant="soft">{{ kit.source === 'deployed' ? 'Deployed' : 'Installed' }}</UBadge>
        </li>
      </ul>
      <p class="text-sm text-muted">Kits change at their source: an installed Kit on npm, a deployed one in its repository.</p>
    </template>
  </section>
</template>
