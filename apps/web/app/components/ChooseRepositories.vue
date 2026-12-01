<script setup lang="ts">
import type { ForgeGroup, ForgeRepositoryBindResult, ForgeRepositoryList } from '@kitman/core'
import { ForgeLabels } from '@kitman/core/browser'
import { kitmanRequest } from '~/utils/browser-request'
import { choiceLabel, coveringGroup, effectiveChoice, repositoryPage, selectAllState } from '~/utils/repository-choice'

const props = defineProps<{ initialConnectionId?: string }>()

const emit = defineEmits<{ bound: [result: ForgeRepositoryBindResult] }>()

const workspaceOwner = 'workspace'

const config = useRuntimeConfig()

const queryClient = useQueryClient()

const workspaceId = useSelectedWorkspaceId()

const client = () => createKitmanClient(config.public.kitmanApiBaseUrl)

const connections = useForgeConnectionsQuery(workspaceId)

const teams = useQuery({
  queryKey: computed(() => ['kitman', 'choose-repositories', 'teams', workspaceId.value]),
  enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
  queryFn: async ({ signal }) =>
    (await kitmanRequest('listTeams', client().listTeams(workspaceId.value), signal)).items,
  retry: false
})

const connected = computed(() => (connections.data.value ?? []).filter(connection => connection.status === 'connected'))


const connectionItems = computed(() =>
  connected.value.map(connection => ({
    label: `${ForgeLabels[connection.provider]} ${connection.externalAccountLogin ?? connection.host}`,
    value: connection.id
  }))
)

const connectionId = ref('')

const connection = computed(() => connected.value.find(candidate => candidate.id === connectionId.value))

const groups = useQuery<readonly ForgeGroup[]>({
  queryKey: computed(() => ['kitman', 'choose-repositories', 'groups', workspaceId.value, connectionId.value]),
  enabled: useHydratedQueryEnabled(() => connection.value?.provider === 'gitlab'),
  queryFn: async ({ signal }) =>
    (
      await kitmanRequest(
        'listForgeGroups',
        client().listForgeGroups(workspaceId.value, connectionId.value),
        signal
      )
    ).items,
  retry: false
})

const groupsSettling = computed(() => connection.value?.provider === 'gitlab' && groups.isFetching.value)

const repositories = ref<ForgeRepositoryList['items']>([])

const nextPage = ref<number>()

const chosen = ref<string[]>([])

const chosenGroups = ref<string[]>([])

const filter = ref('')

const page = ref(1)

const groupPage = ref(1)

const pageSize = 20

const ownerChoice = ref(workspaceOwner)

const loading = ref(false)

const listError = ref('')

const binding = ref(false)

const bindVariant = useMainActionVariant()

const error = ref('')

const result = ref<ForgeRepositoryBindResult>()

const matches = (text: string) => text.toLowerCase().includes(filter.value.trim().toLowerCase())

const shownGroups = computed(() => (groups.data.value ?? []).filter(group => matches(group.fullPath)))

const shownRepositories = computed(() => repositories.value.filter(repository => matches(repository.fullPath)))

const pager = computed(() => repositoryPage(shownRepositories.value, page.value, pageSize, nextPage.value !== undefined))

const groupPager = computed(() => repositoryPage(shownGroups.value, groupPage.value, pageSize, false))

const choosableRepositories = computed(() => repositories.value.filter(repository => !repository.bound))

const choice = computed(() => effectiveChoice({ groups: chosenGroups.value, repositories: chosen.value }))

const allState = computed(() =>
  selectAllState(
    choosableRepositories.value.length + (groups.data.value?.length ?? 0) + (nextPage.value === undefined ? 0 : 1),
    chosen.value.length + chosenGroups.value.length
  )
)

const nothingChosen = computed(() => choice.value.groups.length + choice.value.repositories.length === 0)

const ownerItems = computed(() => [
  { label: 'Workspace', value: workspaceOwner },
  ...(teams.data.value ?? []).map(team => ({ label: team.name, value: team.id }))
])

const eventsCopy = computed(() => {
  if (connection.value?.provider === 'github')
    return connection.value.webhookActive
      ? "and their Tasks move with their ChangeRequests through Kitman's GitHub App"
      : 'though Kitman makes no webhooks there, so their Tasks do not move with their ChangeRequests'

  if (connection.value?.eventIngress === 'off')
    return `though ${ForgeLabels[connection.value.provider]} makes no webhooks Kitman can use, so their Tasks do not move with their ChangeRequests`

  return 'and Kitman makes a webhook on each so their Tasks move with their ChangeRequests'
})

const ownerName = computed(() => ownerItems.value.find(item => item.value === ownerChoice.value)?.label ?? 'Workspace')

/** A connection asked for before the list could show it; settled once the list loads. */
const requestedConnectionId = ref(props.initialConnectionId)

function settleConnection() {
  const list = connected.value
  const requested = requestedConnectionId.value

  if (requested !== undefined && list.some(candidate => candidate.id === requested)) connectionId.value = requested
  else if (!list.some(candidate => candidate.id === connectionId.value)) connectionId.value = list[0]?.id ?? ''

  if (list.length > 0) requestedConnectionId.value = undefined
}

function selectConnection(id: string) {
  requestedConnectionId.value = id
  settleConnection()
}

defineExpose({ selectConnection })

watch(connected, settleConnection, { immediate: true })


watch(
  connectionId,
  async () => {
    repositories.value = []
    chosen.value = []
    chosenGroups.value = []
    nextPage.value = undefined
    page.value = 1
    groupPage.value = 1
    result.value = undefined

    if (connectionId.value !== '') await load(1)
  },
  { immediate: true }
)

async function load(page: number) {
  const requested = connectionId.value
  loading.value = true
  listError.value = ''

  try {
    const listing = await kitmanRequest(
      'listForgeRepositories',
      client().listForgeRepositories(workspaceId.value, requested, page)
    )

    if (requested !== connectionId.value) return
    repositories.value = [...repositories.value, ...listing.items]
    nextPage.value = listing.nextPage
  } catch (failure) {
    if (requested === connectionId.value)
      listError.value = failure instanceof Error ? failure.message : 'The repositories could not be listed.'
  } finally {
    if (requested === connectionId.value) loading.value = false
  }
}

watch(filter, () => {
  page.value = 1
  groupPage.value = 1
})

async function showNextPage() {
  const requested = connectionId.value
  const wanted = pager.value.page + 1

  if (pager.value.page === pager.value.pageCount && nextPage.value !== undefined) await load(nextPage.value)

  if (requested === connectionId.value) page.value = Math.min(wanted, pager.value.pageCount)
}

/** Loads every page left; false when the connection changed under it. */
async function loadAll() {
  const requested = connectionId.value

  while (nextPage.value !== undefined && listError.value === '' && requested === connectionId.value)
    await load(nextPage.value)

  return requested === connectionId.value
}

function toggle(list: string[], fullPath: string, checked: boolean | 'indeterminate') {
  return checked === true ? [...list, fullPath] : list.filter(path => path !== fullPath)
}

async function toggleAll(checked: boolean | 'indeterminate') {
  if (checked !== true) {
    chosen.value = []
    chosenGroups.value = []

    return
  }

  if (!(await loadAll())) return

  chosen.value = choosableRepositories.value.map(repository => repository.fullPath)
  chosenGroups.value = (groups.data.value ?? []).map(group => group.fullPath)
}

async function bind() {
  binding.value = true
  error.value = ''
  result.value = undefined

  try {
    const bound = await kitmanRequest(
      'bindForgeRepositories',
      client().bindForgeRepositories(workspaceId.value, connectionId.value, {
        repositories: [...choice.value.repositories],
        ...(choice.value.groups.length === 0 ? undefined : { groups: [...choice.value.groups] }),
        ...(ownerChoice.value === workspaceOwner ? undefined : { teamId: ownerChoice.value })
      })
    )

    result.value = bound
    chosen.value = []
    chosenGroups.value = []
    repositories.value = repositories.value.map(repository =>
      bound.bound.some(binding => binding.owner === repository.owner && binding.name === repository.name)
        ? { ...repository, bound: true }
        : repository
    )
    await queryClient.invalidateQueries({ queryKey: ['kitman'] })
    emit('bound', bound)
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : 'The repositories could not be bound.'
  } finally {
    binding.value = false
  }
}
</script>

<template>
  <div class="space-y-4">
    <div v-if="connections.isPending.value" class="space-y-2" aria-label="Loading connections">
      <USkeleton class="h-9 w-full" />
      <USkeleton class="h-24 w-full" />
    </div>

    <UAlert
      v-else-if="connections.isError.value"
      role="alert"
      color="error"
      variant="soft"
      title="Your forge connections could not be loaded."
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: () => connections.refetch() }]"
    />

    <UAlert
      v-else-if="connected.length === 0"
      color="neutral"
      variant="subtle"
      title="No connected forge"
      description="Connect a forge first; its repositories show here."
    />

    <template v-else-if="connection">
      <p class="text-sm text-muted">
        Kitman works only in the repositories you bind: Runs push branches and open ChangeRequests there,
        {{ eventsCopy }}. It leaves the rest of this connection's repositories alone.
      </p>

      <UFormField v-if="connected.length > 1" label="Connection">
        <USelect v-model="connectionId" :items="connectionItems" class="w-full" />
      </UFormField>

      <div class="kitman-choice-toolbar">
        <UCheckbox
          :model-value="allState"
          :disabled="loading || groupsSettling || (repositories.length === 0 && (groups.data.value ?? []).length === 0)"
          :label="allState === true ? 'Deselect all' : 'Select all'"
          @update:model-value="toggleAll"
        />
        <UInput
          v-model="filter"
          type="search"
          icon="i-lucide-search"
          :placeholder="connection.provider === 'gitlab' ? 'Search groups and repositories' : 'Search repositories'"
          aria-label="Search"
          class="min-w-0 flex-1"
        />
      </div>
      <p v-if="filter.trim() && nextPage !== undefined && !loading && !listError" class="text-sm text-muted">
        Searching the {{ repositories.length }} repositories loaded so far.
        <UButton label="Search them all" color="neutral" variant="link" class="p-0" @click="loadAll" />
      </p>

      <fieldset v-if="connection.provider === 'gitlab' && (groups.data.value ?? []).length > 0" class="space-y-2">
        <legend class="text-sm font-semibold">Groups</legend>
        <p class="text-sm text-muted">A group brings in every repository it holds, subgroups included.</p>
        <ul class="space-y-2" aria-label="Groups">
          <li v-for="group in groupPager.items" :key="group.fullPath">
            <UCheckbox
              :model-value="coveringGroup(group.fullPath, chosenGroups) !== undefined || chosenGroups.includes(group.fullPath)"
              :disabled="coveringGroup(group.fullPath, chosenGroups) !== undefined"
              :label="group.fullPath"
              :description="
                coveringGroup(group.fullPath, chosenGroups) === undefined
                  ? group.name
                  : `In ${coveringGroup(group.fullPath, chosenGroups)}`
              "
              @update:model-value="chosenGroups = toggle(chosenGroups, group.fullPath, $event)"
            />
          </li>
        </ul>
        <nav v-if="groupPager.pageCount > 1" class="flex items-center gap-3" aria-label="Group pages">
          <UButton
            label="Previous"
            icon="i-lucide-chevron-left"
            size="sm"
            color="neutral"
            variant="outline"
            :disabled="!groupPager.hasPrevious"
            :title="!groupPager.hasPrevious ? 'This is the first page' : undefined"
            @click="groupPage = groupPager.page - 1"
          />
          <span class="text-sm text-muted" aria-live="polite">{{ groupPager.label }}</span>
          <UButton
            label="Next"
            trailing-icon="i-lucide-chevron-right"
            size="sm"
            color="neutral"
            variant="outline"
            :disabled="!groupPager.hasNext"
            :title="!groupPager.hasNext ? 'This is the last page' : undefined"
            @click="groupPage = groupPager.page + 1"
          />
        </nav>
      </fieldset>
      <p v-else-if="groups.isError.value" role="alert" class="text-sm text-error">
        The GitLab groups could not be listed; choose repositories one by one.
      </p>

      <fieldset class="space-y-2">
        <legend v-if="connection.provider === 'gitlab'" class="text-sm font-semibold">Repositories</legend>
        <ul class="space-y-2" aria-label="Repositories">
          <li v-for="repository in pager.items" :key="repository.providerRepositoryId">
            <UCheckbox
              :model-value="
                repository.bound ||
                coveringGroup(repository.fullPath, chosenGroups) !== undefined ||
                chosen.includes(repository.fullPath)
              "
              :disabled="repository.bound || coveringGroup(repository.fullPath, chosenGroups) !== undefined"
              :label="repository.fullPath"
              :description="
                repository.bound
                  ? `${repository.defaultTargetBranch}, already bound`
                  : coveringGroup(repository.fullPath, chosenGroups) === undefined
                    ? repository.defaultTargetBranch
                    : `${repository.defaultTargetBranch}, in ${coveringGroup(repository.fullPath, chosenGroups)}`
              "
              @update:model-value="chosen = toggle(chosen, repository.fullPath, $event)"
            />
          </li>
        </ul>

        <div v-if="loading" class="space-y-2" aria-label="Loading repositories">
          <USkeleton v-for="row in 3" :key="row" class="h-10 w-full" />
        </div>
        <UAlert
          v-else-if="listError"
          role="alert"
          color="error"
          variant="soft"
          :title="listError"
          :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: () => load(nextPage ?? 1) }]"
        />
        <div v-else-if="repositories.length === 0" class="space-y-2">
          <p>This connection reaches no repositories Kitman can bind. Archived and empty ones are left out.</p>
          <ConnectGithub
            v-if="connection.provider === 'github' && connection.host === 'github.com'"
            label="Choose repositories on GitHub"
            size="sm"
          />
        </div>
        <p v-else-if="shownRepositories.length === 0 && shownGroups.length === 0" class="text-sm text-muted">
          Nothing matches “{{ filter }}”.
        </p>
        <nav
          v-if="!listError && (pager.pageCount > 1 || nextPage !== undefined)"
          class="flex items-center gap-3"
          aria-label="Repository pages"
        >
          <UButton
            label="Previous"
            icon="i-lucide-chevron-left"
            size="sm"
            color="neutral"
            variant="outline"
            :disabled="!pager.hasPrevious || loading"
            :title="loading ? 'Loading repositories' : !pager.hasPrevious ? 'This is the first page' : undefined"
            @click="page = pager.page - 1"
          />
          <span class="text-sm text-muted" aria-live="polite">{{ pager.label }}</span>
          <UButton
            label="Next"
            trailing-icon="i-lucide-chevron-right"
            size="sm"
            color="neutral"
            variant="outline"
            :disabled="!pager.hasNext || loading"
            :title="loading ? 'Loading repositories' : !pager.hasNext ? 'This is the last page' : undefined"
            @click="showNextPage"
          />
        </nav>
      </fieldset>

      <form class="kitman-choice-save" @submit.prevent="bind">
        <UFormField label="Owner" help="The Workspace, or the one Team everything you bind together belongs to.">
          <USelect v-model="ownerChoice" :items="ownerItems" class="w-full" />
        </UFormField>
        <UButton
          type="submit"
          :label="nothingChosen ? 'Choose something to bind' : `Bind ${choiceLabel(choice)}`"
          icon="i-lucide-git-branch-plus"
          :variant="bindVariant"
          :loading="binding"
          :disabled="nothingChosen"
          :title="nothingChosen ? 'Choose a group or repository first' : undefined"
        />
      </form>
    </template>

    <UAlert
      v-if="result"
      role="status"
      :color="result.bound.length > 0 ? 'success' : 'neutral'"
      variant="soft"
      :title="
        result.bound.length > 0
          ? `Bound ${choiceLabel({ groups: [], repositories: result.bound.map(binding => binding.name) })} into ${ownerName}`
          : `Nothing new to bind into ${ownerName}`
      "
    >
      <template #description>
        <p v-if="result.bound.length > 0">
          {{ result.bound.map(binding => `${binding.owner}/${binding.name}`).join(', ') }}
        </p>
        <p v-if="result.alreadyBound.length > 0">
          Already bound, left as they were:
          {{ result.alreadyBound.map(binding => `${binding.owner}/${binding.name}`).join(', ') }}
        </p>
      </template>
    </UAlert>

    <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
  </div>
</template>

<style scoped>
.kitman-choice-save {
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: grid;
  gap: 0.75rem;
  padding-block: 0.75rem;
  border-top: 1px solid var(--kitman-border);
  background: var(--ui-bg);
}

.kitman-choice-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem 1rem;
}
</style>
