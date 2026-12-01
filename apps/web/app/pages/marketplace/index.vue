<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { MarketplaceItem } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  addedAnnouncement,
  addStep,
  installedKit,
  kindLabel,
  kitPreviewAtom,
  kitPreviewSections,
  marketplaceAction,
  marketplaceAtom,
  visibleItems,
  type MarketplaceFilter
} from '~/utils/marketplace'
import { teamsAtom } from '~/utils/team-atoms'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Marketplace' })

const route = useRoute()

const router = useRouter()

const workspaceId = useSelectedWorkspaceId()

const workspaceDirectory = useWorkspaceDirectoryQuery(computed(() => (workspaceId.value ? [workspaceId.value] : [])))

const workspaceName = computed(
  () => workspaceDirectory.data.value?.find(workspace => workspace.id === workspaceId.value)?.name ?? 'this Workspace'
)

const teams = useAtomValue(() => teamsAtom(workspaceId.value))

const teamItems = computed(() => readValue(readView(teams.value))?.items ?? [])

/** Empty adds to the Workspace. */
const teamId = ref('')

const workspaceTarget = 'workspace'

// A select item cannot have an empty value.
const targetChoice = computed({
  get: () => teamId.value || workspaceTarget,
  set: (value: string) => (teamId.value = value === workspaceTarget ? '' : value)
})

const targetItems = computed(() => [
  { label: `${workspaceName.value} Workspace`, value: workspaceTarget },
  ...teamItems.value.map(team => ({ label: team.name, value: team.id }))
])

const target = computed(() =>
  teamId.value === '' ? workspaceName.value : (teamItems.value.find(team => team.id === teamId.value)?.name ?? 'this Team')
)

const read = useAtomValue(() => marketplaceAtom(workspaceId.value)(teamId.value))

const view = computed(() => readView(read.value))

const items = computed(() => readValue(view.value)?.items ?? [])

const kinds = ['all', 'added'] as const

const kind = computed<MarketplaceFilter['kind']>({
  get: () => kinds.find(value => value === route.query.kind) ?? 'all',
  set: value => router.replace({ query: { ...route.query, kind: value === 'all' ? undefined : value } })
})

const kindChips = computed(() =>
  kinds.map(value => ({
    value,
    label: value === 'all' ? 'All' : `Added to ${target.value}`
  }))
)

const categories = computed(() => [...new Set(items.value.map(item => item.category))].toSorted())

const category = ref('')

const categoryChips = computed(() => ['', ...categories.value].map(name => ({ value: name, label: name === '' ? 'Every category' : name })))

const q = ref('')

const clearFilters = () => {
  kind.value = 'all'
  category.value = ''
  q.value = ''
}

const shown = computed(() => visibleItems(items.value, { kind: kind.value, category: category.value, q: q.value }))

const selected = computed(() => {
  const asked = route.query.item

  return RuntimeType.isString(asked) ? items.value.find(item => item.id === asked) : undefined
})

const detailHeading = useTemplateRef<HTMLElement>('detailHeading')

const itemOpener = (id: string) => `marketplace-open-${id}`

const wide = useWideLayout()

/** Below 1024px the open Kit is the whole page, so Back returns to the list. */
async function select(item: MarketplaceItem | undefined) {
  const closing = selected.value
  const opensPage = item !== undefined && closing === undefined && !wide.value

  await router[opensPage ? 'push' : 'replace']({ query: { ...route.query, item: item?.id } })
  await nextTick()

  if (item !== undefined) detailHeading.value?.focus()
  else if (closing !== undefined) document.getElementById(itemOpener(closing.id))?.focus()
}

/** An npm Kit shows what it brings before it is added, so its card opens the details instead. */
const addsFromCard = (item: MarketplaceItem) => addStep(marketplaceAction(item, target.value), false, previewView.value) !== 'preview'

const selectedPreview = computed(() => {
  const action = selected.value === undefined ? undefined : marketplaceAction(selected.value, target.value)

  return action?.state === 'add' ? action.preview : undefined
})

const previewRead = useAtomValue(() => kitPreviewAtom(workspaceId.value)(selectedPreview.value ?? '')(''))

const previewView = computed(() => readView(previewRead.value))

const previewSections = computed(() =>
  previewView.value.state === 'ready' ? kitPreviewSections(previewView.value.value) : []
)

const selectedAddWaits = computed(
  () =>
    selected.value !== undefined && addStep(marketplaceAction(selected.value, target.value), true, previewView.value) === 'wait'
)

const addWaitReason = computed(() =>
  previewView.value.state === 'failed' || previewView.value.state === 'stale'
    ? 'What it brings could not be read, so it cannot be added'
    : 'Wait until it shows what it adds'
)

const announcement = ref('')

const { adding, failed, addItem: addKit, controlItem } = useKitControls(
  () => workspaceId.value,
  () => teamId.value,
  added => {
    announcement.value = addedAnnouncement(added, target.value)
  }
)

const addItem = (item: MarketplaceItem) => {
  announcement.value = ''

  return addKit(item)
}

function offerAdd(item: MarketplaceItem) {
  const step = addStep(marketplaceAction(item, target.value), selected.value?.id === item.id, previewView.value)

  if (step === 'preview') return select(item)

  return step === 'add' ? addItem(item) : undefined
}

</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div>
            <h1>Marketplace</h1>
            <p class="text-sm text-muted">Kits shared as git and npm packages. Kitman keeps a reference to each.</p>
          </div>
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="The Marketplace adds to a workspace or one of its Teams."
        />
        <ClientOnly v-else>
          <div class="kitman-marketplace-controls">
            <UInput
              v-show="wide || !selected"
              v-model="q"
              icon="i-lucide-search"
              type="search"
              autocomplete="off"
              placeholder="Search"
              aria-label="Search the Marketplace"
              class="w-full sm:w-64"
            />
            <UFormField label="Add to" class="kitman-marketplace-target">
              <USelect v-model="targetChoice" :items="targetItems" class="w-full sm:w-56" />
            </UFormField>
          </div>
          <div v-show="wide || !selected" class="kitman-marketplace-filters">
            <CommonFilterChips v-model="kind" label="Kind" :items="kindChips" visible-label />
            <CommonFilterChips
              v-if="categories.length > 1"
              v-model="category"
              label="Category"
              :items="categoryChips"
              visible-label
              class="kitman-marketplace-category"
            />
          </div>

          <p class="sr-only" role="status">{{ announcement }}</p>

          <div class="kitman-marketplace-workspace" :class="{ 'has-detail': selected }">
            <div v-show="wide || !selected" class="kitman-marketplace-list">
              <section aria-labelledby="marketplace-items-heading">
                <h2 id="marketplace-items-heading" class="sr-only">Items</h2>
                <ul v-if="view.state === 'loading'" class="kitman-marketplace-tiles" aria-busy="true" aria-label="Loading the Marketplace">
                  <li v-for="index in 3" :key="index"><USkeleton class="h-36" /></li>
                </ul>
                <UAlert
                  v-else-if="view.state === 'failed'"
                  color="error"
                  variant="soft"
                  icon="i-lucide-circle-alert"
                  title="The Marketplace could not be read"
                  :description="view.message"
                  role="alert"
                />
                <UEmpty
                  v-else-if="shown.length === 0"
                  icon="i-lucide-puzzle"
                  title="Nothing matches"
                  description="Try another kind or category, or clear the search."
                  :actions="[{ label: 'Clear filters', icon: 'i-lucide-filter-x', color: 'neutral', variant: 'outline', onClick: clearFilters }]"
                />
                <ul v-else class="kitman-marketplace-tiles" aria-label="Items">
                  <li v-for="item in shown" :key="`${item.kind}:${item.id}`" class="kitman-marketplace-tile" :class="{ 'is-selected': selected?.id === item.id }">
                    <div class="kitman-marketplace-tile-head">
                      <span class="kitman-marketplace-logo" aria-hidden="true">{{ item.name[0] }}</span>
                      <div class="min-w-0">
                        <h3>
                          <button :id="addsFromCard(item) ? itemOpener(item.id) : undefined" type="button" class="kitman-marketplace-open" :aria-expanded="selected?.id === item.id" @click="select(item)">
                            {{ item.name }}
                          </button>
                        </h3>
                        <p class="text-xs text-muted">{{ kindLabel[item.kind] }} · {{ item.publisher }}</p>
                      </div>
                    </div>
                    <p class="text-sm">{{ item.description }}</p>
                    <p class="kitman-marketplace-source" :title="item.source">
                      <span v-for="(token, index) in item.source.split(' ')" :key="index">{{ token }}</span>
                    </p>
                    <MarketplaceAction
                      v-if="addsFromCard(item)"
                      :action="marketplaceAction(item, target)"
                      :adding="adding === item.id"
                      :workspace-id="workspaceId"
                      :kit="installedKit(item)"
                      :item-name="item.name"
                      @add="offerAdd(item)"
                      @control="chosen => controlItem(item, chosen)"
                    />
                    <div v-else class="kitman-marketplace-action">
                      <UButton
                        :id="itemOpener(item.id)"
                        label="Details"
                        icon="i-lucide-panel-right-open"
                        size="sm"
                        color="neutral"
                        variant="outline"
                        :aria-label="`Details of ${item.name}`"
                        :aria-expanded="selected?.id === item.id"
                        @click="select(item)"
                      />
                    </div>
                    <UAlert
                      v-if="failed?.itemId === item.id && selected?.id !== item.id"
                      color="error"
                      variant="soft"
                      icon="i-lucide-circle-alert"
                      :title="failed.title"
                      :description="failed.message"
                      role="alert"
                    />
                  </li>
                </ul>
              </section>
            </div>
            <aside v-if="selected" class="kitman-marketplace-detail" :aria-label="selected.name" @keydown.esc="select(undefined)">
              <div class="flex items-center justify-between gap-2">
                <h2 ref="detailHeading" tabindex="-1" class="text-lg font-semibold">{{ selected.name }}</h2>
                <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="sm" :aria-label="`Close ${selected.name}`" @click="select(undefined)" />
              </div>
              <p class="text-sm text-muted">{{ kindLabel[selected.kind] }} by {{ selected.publisher }}</p>
              <p class="text-sm">{{ selected.description }}</p>
              <dl class="kitman-marketplace-facts">
                <dt>Source</dt>
                <dd><code>{{ selected.source }}</code></dd>
                <dt>Category</dt>
                <dd>{{ selected.category }}</dd>
                <dt>Add to</dt>
                <dd>{{ target }}</dd>
              </dl>
              <USkeleton v-if="selectedPreview && previewView.state === 'loading'" class="h-24" aria-busy="true" aria-label="Reading what it brings" />
              <UAlert
                v-else-if="selectedPreview && (previewView.state === 'failed' || previewView.state === 'stale')"
                color="error"
                variant="soft"
                icon="i-lucide-circle-alert"
                title="What it brings could not be read"
                :description="`${previewView.message}. Add waits until it can be shown.`"
                role="alert"
              />
              <dl v-if="previewSections.length > 0" aria-label="What it brings" class="kitman-marketplace-facts">
                <template v-for="section in previewSections" :key="section.heading">
                  <dt>{{ section.heading }}</dt>
                  <dd>
                    <ul>
                      <li v-for="line in section.lines" :key="line">{{ line }}</li>
                    </ul>
                  </dd>
                </template>
              </dl>
              <MarketplaceAction
                :action="marketplaceAction(selected, target)"
                :adding="adding === selected.id"
                :workspace-id="workspaceId"
                :kit="installedKit(selected)"
                :item-name="selected.name"
                :disabled="selectedAddWaits"
                :disabled-reason="addWaitReason"
                detail
                @add="offerAdd(selected)"
                @control="chosen => controlItem(selected!, chosen)"
              />
              <UAlert
                v-if="failed?.itemId === selected.id"
                color="error"
                variant="soft"
                icon="i-lucide-circle-alert"
                :title="failed.title"
                :description="failed.message"
                role="alert"
              />
            </aside>
          </div>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
