<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { readView } from '~/utils/kitman-atoms'
import { releaseRepositoriesAtom } from '~/utils/releases'

const props = defineProps<{ workspaceId: string }>()

const registry = injectRegistry()

const repositories = useAtomValue(() => releaseRepositoriesAtom(props.workspaceId))

const view = computed(() => readView(repositories.value))

const reload = () => registry.refresh(releaseRepositoriesAtom(props.workspaceId))
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading repositories">
    <USkeleton v-for="index in 3" :key="index" class="h-12" />
  </div>
  <UAlert
    v-else-if="view.state === 'failed'"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="Repositories could not be read"
    :description="view.message"
    :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    role="alert"
  />
  <UEmpty
    v-else-if="view.value.items.length === 0"
    icon="i-lucide-git-branch"
    title="No repositories yet"
    description="Connect a repository in Settings to see its Releases."
    :actions="[{ label: 'Open Settings', to: '/settings/forges' }]"
  />
  <ol v-else class="kitman-resource-ledger" aria-label="Repositories">
    <li v-for="repository in view.value.items" :key="repository.id" class="kitman-resource-row">
      <div class="kitman-resource-copy">
        <p class="kitman-resource-kicker">{{ repository.host }} · default branch {{ repository.defaultTargetBranch }}</p>
        <h2 class="kitman-resource-title">
          <NuxtLink :to="`/releases/${encodeURIComponent(repository.id)}`">{{ repository.owner }}/{{ repository.name }}</NuxtLink>
        </h2>
      </div>
    </li>
  </ol>
</template>
