<script setup lang="ts">
definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Runs' })

const workspaceId = useSelectedWorkspaceId()

const newWork = useNewWork()

const route = useRoute()

const router = useRouter()

const views = [
  { label: 'Runs', value: 'runs', icon: 'i-lucide-play' },
  { label: 'Search files', value: 'search', icon: 'i-lucide-file-search' }
]

const activeView = computed<string>({
  get: () => (route.query.view === 'search' ? 'search' : 'runs'),
  set: value =>
    router.replace({
      query: { ...route.query, view: value === 'runs' ? undefined : value }
    })
})
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1 id="runs-heading">Runs</h1></div>
          <UButton icon="i-lucide-play" label="New run" @click="newWork = { what: 'run' }" />
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Runs are listed per workspace."
        />
        <ClientOnly v-else>
          <UTabs v-model="activeView" :items="views" :content="false" variant="link" class="mb-4" />
          <RunsRunFileSearch v-if="activeView === 'search'" :workspace-id="workspaceId" />
          <RunsRunList v-else :workspace-id="workspaceId" />
          <template #fallback>
            <div class="space-y-2" aria-busy="true" aria-label="Loading Runs">
              <USkeleton v-for="index in 6" :key="index" class="h-14" />
            </div>
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
