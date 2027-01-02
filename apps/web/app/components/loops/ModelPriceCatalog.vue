<script setup lang="ts">
import type {
  ModelPriceList,
  ModelPriceListItem,
  ModelPriceOverride,
  ModelPriceShow,
  ModelProfile,
  ModelProfileList
} from '@kitman/core'
import ModelPriceHistoryModal from '~/components/loops/ModelPriceHistoryModal.vue'
import ModelPriceOverrideModal from '~/components/loops/ModelPriceOverrideModal.vue'
import { agentMarks } from '~/utils/agent-catalog'
import { kitmanRequest } from '~/utils/browser-request'
import { harnessLabel } from '~/utils/model-routing'
import {
  catalogueListPrices,
  dedupeOverrides,
  formatUsdPerMillion,
  isOverrideEditableInOwner,
  isSafeHttpUrl,
  modelPriceErrorMessage,
  modelPriceLayerColor,
  modelPriceLayerLabel,
  modelPriceOverrideLayer,
  modelPriceSourceLabel,
  modelPriceTokenClasses,
  modelPriceTokenClassLabel,
  overrideHarnessLabel,
  overrideScopeLabel,
  overrideTargetLabel,
  resolveInheritedModelPrices,
  type ModelPriceHistoryTarget,
  type ModelPriceTarget
} from '~/utils/model-prices'
import { isWorkspaceAdmin } from '~~/shared/types/settings'

const props = defineProps<{
  workspaceId: string
  teamId: string
  teamName?: string | undefined
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

const authSession = useAuthSessionQuery(computed(() => props.workspaceId))

/**
 * Edit permissions match the API (`apps/api/src/routes/model-prices.ts`):
 * - Workspace overrides require Workspace owner or admin.
 * - Team overrides require Team content access (any member who can open the Team).
 */
const canEdit = computed(() =>
  props.teamId ? authSession.data.value?.workspaceRole !== undefined : isWorkspaceAdmin(authSession.data.value)
)

const ownerLabel = computed(() =>
  props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'
)

const scopeDescription = computed(() =>
  props.teamId
    ? `Model prices effective for ${ownerLabel.value}. Fields resolve Team Profile → Team model → Workspace Profile → Workspace model → Catalogue.`
    : 'Shipped model price catalogue and Workspace overrides (USD per 1M tokens). Teams can overlay Team overrides.'
)

const pricesQuery = useQuery<ModelPriceList>({
  queryKey: computed(() => ['kitman', 'model-prices', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listModelPrices',
      createKitmanClient(apiBaseUrl).listModelPrices(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const profilesQuery = useQuery<ModelProfileList>({
  queryKey: computed(() => ['kitman', 'model-profiles', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listModelProfiles',
      createKitmanClient(apiBaseUrl).listModelProfiles(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const profiles = computed(() => profilesQuery.data.value?.items ?? [])

const profilesKey = computed(() =>
  profiles.value.map(profile => `${profile.id}:${profile.revision}:${profile.harness}:${profile.model}`).join('|')
)

type ProfilePriceShowResult = {
  readonly shows: ReadonlyMap<string, ModelPriceShow>
  readonly errors: ReadonlyMap<string, string>
}

const profilePriceShowsQuery = useQuery<ProfilePriceShowResult>({
  queryKey: computed(() => ['kitman', 'model-prices', 'profile-shows', props.workspaceId, props.teamId, profilesKey.value]),
  enabled: useHydratedQueryEnabled(
    () => Boolean(props.workspaceId) && profilesQuery.isSuccess.value && profiles.value.length > 0
  ),
  retry: false,
  queryFn: async ({ signal }) => {
    const client = createKitmanClient(apiBaseUrl)
    const snapshot = [...profiles.value]

    const settled = await Promise.allSettled(
      snapshot.map(profile =>
        kitmanRequest(
          'showModelPrice',
          client.showModelPrice(props.workspaceId, profile.model, {
            ...(props.teamId ? { teamId: props.teamId } : undefined),
            harness: profile.harness,
            profile: profile.name
          }),
          signal
        )
      )
    )

    const shows = new Map<string, ModelPriceShow>()
    const errors = new Map<string, string>()

    snapshot.forEach((profile, index) => {
      const outcome = settled[index]

      if (outcome?.status === 'fulfilled') shows.set(profile.id, outcome.value)
      else if (outcome?.status === 'rejected') {
        errors.set(profile.id, outcome.reason instanceof Error ? outcome.reason.message : 'Could not load price.')
      }
    })

    return { shows, errors }
  }
})

const catalogueItems = computed(() => pricesQuery.data.value?.items ?? [])

const overriddenItems = computed(() => catalogueItems.value.filter(item => item.hasOverrides))

const overriddenModelsKey = computed(() =>
  overriddenItems.value.map(item => `${item.harness}:${item.model}`).join('|')
)

type OverriddenModelShowsResult = {
  readonly shows: readonly ModelPriceShow[]
  readonly errors: readonly { readonly model: string; readonly message: string }[]
}

const overriddenModelShowsQuery = useQuery<OverriddenModelShowsResult>({
  queryKey: computed(() => [
    'kitman',
    'model-prices',
    'model-shows',
    props.workspaceId,
    props.teamId,
    overriddenModelsKey.value
  ]),
  enabled: useHydratedQueryEnabled(
    () => Boolean(props.workspaceId) && pricesQuery.isSuccess.value && overriddenItems.value.length > 0
  ),
  retry: false,
  queryFn: async ({ signal }) => {
    const client = createKitmanClient(apiBaseUrl)
    const snapshot = [...overriddenItems.value]

    const settled = await Promise.allSettled(
      snapshot.map(item =>
        kitmanRequest(
          'showModelPrice',
          client.showModelPrice(props.workspaceId, item.model, {
            ...(props.teamId ? { teamId: props.teamId } : undefined),
            ...(item.harness !== 'any' ? { harness: item.harness } : undefined)
          }),
          signal
        )
      )
    )

    const shows: ModelPriceShow[] = []
    const errors: { model: string; message: string }[] = []

    snapshot.forEach((item, index) => {
      const outcome = settled[index]

      if (outcome?.status === 'fulfilled') shows.push(outcome.value)
      else if (outcome?.status === 'rejected') {
        errors.push({
          model: item.model,
          message: modelPriceErrorMessage(outcome.reason, `Could not load overrides for ${item.model}.`)
        })
      }
    })

    return { shows, errors }
  }
})

const overriddenModelErrors = computed(() => overriddenModelShowsQuery.data.value?.errors ?? [])

const profileMarks = computed(() => agentMarks(profiles.value.map(profile => profile.name)))

const catalogueMarks = computed(() => agentMarks(catalogueItems.value.map(item => item.id ?? `${item.harness}/${item.model}`)))

const profileShowOf = (profile: ModelProfile): ModelPriceShow | undefined =>
  profilePriceShowsQuery.data.value?.shows.get(profile.id)

const profileErrorOf = (profile: ModelProfile): string | undefined =>
  profilePriceShowsQuery.data.value?.errors.get(profile.id)

const activeOverrides = computed(() => {
  const allShows: ModelPriceShow[] = [
    ...(profilePriceShowsQuery.data.value ? [...profilePriceShowsQuery.data.value.shows.values()] : []),
    ...(overriddenModelShowsQuery.data.value?.shows ?? [])
  ]

  return dedupeOverrides(allShows)
})

const overridesLoading = computed(
  () =>
    pricesQuery.isPending.value ||
    profilesQuery.isPending.value ||
    (overriddenItems.value.length > 0 && overriddenModelShowsQuery.isPending.value) ||
    (profiles.value.length > 0 && profilePriceShowsQuery.isPending.value)
)

const overrideModalOpen = ref(false)

const overrideTarget = shallowRef<ModelPriceTarget | undefined>(undefined)

const overrideInvoker = shallowRef<HTMLElement>()

const historyModalOpen = ref(false)

const historyTarget = shallowRef<ModelPriceHistoryTarget | undefined>(undefined)

const historyInvoker = shallowRef<HTMLElement>()

const savedNotice = ref('')

watch(
  () => [props.workspaceId, props.teamId],
  () => {
    savedNotice.value = ''
    overrideModalOpen.value = false
    overrideTarget.value = undefined
    overrideInvoker.value = undefined
    historyModalOpen.value = false
    historyTarget.value = undefined
    historyInvoker.value = undefined
  }
)

const editableCatalogueOverrideOf = (item: ModelPriceListItem): ModelPriceOverride | undefined =>
  activeOverrides.value.find(
    override =>
      override.profileId === undefined &&
      override.model.toLowerCase() === item.model.toLowerCase() &&
      (override.harness?.toLowerCase() ?? 'any') === item.harness.toLowerCase() &&
      isOverrideEditableInOwner(override, props.teamId)
  )

const openNewOverride = (event: MouseEvent) => {
  overrideInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  overrideTarget.value = undefined
  savedNotice.value = ''
  overrideModalOpen.value = true
}

const openProfileOverride = (profile: ModelProfile, event: MouseEvent) => {
  overrideInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  savedNotice.value = ''

  const show = profileShowOf(profile)

  const matchingOverride =
    show?.overrides.find(
      override => override.profileId === profile.id && isOverrideEditableInOwner(override, props.teamId)
    ) ??
    show?.overrides.find(
      override =>
        override.profileId === undefined &&
        override.profileName === profile.name &&
        isOverrideEditableInOwner(override, props.teamId)
    )

  const targetLayer = props.teamId ? 'team_profile' : 'workspace_profile'

  const inherited = resolveInheritedModelPrices({
    model: profile.model,
    harness: profile.harness,
    targetLayer,
    overrides: show?.overrides ?? activeOverrides.value.filter(override => override.profileId === undefined),
    cataloguePrices: show?.catalogue?.prices
  })

  overrideTarget.value = {
    model: profile.model,
    harness: profile.harness,
    profile: profile.name,
    ...(matchingOverride ? { override: matchingOverride } : undefined),
    ...(inherited ? { inherited } : undefined),
    existingOverride: Boolean(matchingOverride)
  }
  overrideModalOpen.value = true
}

const openCatalogueOverride = (item: ModelPriceListItem, event: MouseEvent) => {
  overrideInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  savedNotice.value = ''

  const matchingOverride = editableCatalogueOverrideOf(item)
  const targetLayer = props.teamId ? 'team_model' : 'workspace_model'

  const matchingShow = overriddenModelShowsQuery.data.value?.shows.find(
    show =>
      (show.harness?.toLowerCase() ?? 'any') === item.harness.toLowerCase() &&
      (show.canonicalModel.toLowerCase() === item.model.toLowerCase() ||
        show.model.toLowerCase() === item.model.toLowerCase())
  )

  const inherited = resolveInheritedModelPrices({
    model: item.model,
    ...(item.harness !== 'any' ? { harness: item.harness } : undefined),
    targetLayer,
    overrides: activeOverrides.value,
    cataloguePrices: matchingShow?.catalogue?.prices
  })

  overrideTarget.value = {
    model: item.model,
    ...(item.harness !== 'any' ? { harness: item.harness } : undefined),
    ...(matchingOverride ? { override: matchingOverride } : undefined),
    ...(inherited ? { inherited } : undefined),
    existingOverride: Boolean(matchingOverride)
  }
  overrideModalOpen.value = true
}

const openEditOverride = (override: ModelPriceOverride, event: MouseEvent) => {
  overrideInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  savedNotice.value = ''

  const matchingProfileShow =
    override.profileId !== undefined
      ? [...(profilePriceShowsQuery.data.value?.shows.values() ?? [])].find(
          show => show.profileId === override.profileId
        )
      : undefined

  const matchingModelShow =
    override.profileId === undefined
      ? overriddenModelShowsQuery.data.value?.shows.find(
          show =>
            (show.harness?.toLowerCase() ?? 'any') === (override.harness?.toLowerCase() ?? 'any') &&
            (show.canonicalModel.toLowerCase() === override.model.toLowerCase() ||
              show.model.toLowerCase() === override.model.toLowerCase())
        )
      : undefined

  const candidateOverrides =
    override.profileId !== undefined
      ? (matchingProfileShow?.overrides ??
        activeOverrides.value.filter(
          candidate => candidate.profileId === undefined || candidate.profileId === override.profileId
        ))
      : activeOverrides.value

  const inherited = resolveInheritedModelPrices({
    model: override.model,
    ...(override.harness ? { harness: override.harness } : undefined),
    targetLayer: modelPriceOverrideLayer(override),
    overrides: candidateOverrides,
    cataloguePrices: matchingProfileShow?.catalogue?.prices ?? matchingModelShow?.catalogue?.prices
  })

  overrideTarget.value = {
    model: override.model,
    ...(override.harness ? { harness: override.harness } : undefined),
    ...(override.profileName ? { profile: override.profileName } : undefined),
    override,
    ...(inherited ? { inherited } : undefined),
    existingOverride: true
  }
  overrideModalOpen.value = true
}

const openHistory = (target: ModelPriceHistoryTarget, event?: MouseEvent) => {
  historyInvoker.value = event?.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  historyTarget.value = target
  historyModalOpen.value = true
}

const restoreOverrideFocus = () => {
  nextTick(() => overrideInvoker.value?.focus())
}

const restoreHistoryFocus = () => {
  nextTick(() => historyInvoker.value?.focus())
}

const invalidatePrices = (workspaceId = props.workspaceId) =>
  queryClient.invalidateQueries({ queryKey: ['kitman', 'model-prices', workspaceId] })

const onOverrideSaved = async (result: {
  readonly show: ModelPriceShow
  readonly workspaceId: string
  readonly teamId: string
}) => {
  const sameScope = result.workspaceId === props.workspaceId && result.teamId === props.teamId

  if (sameScope) {
    const subject = result.show.profileName
      ? `Profile ${result.show.profileName}`
      : result.show.canonicalModel

    savedNotice.value = `Saved price override for ${subject} (${ownerLabel.value}).`
  }

  await invalidatePrices(result.workspaceId)
}
</script>

<template>
  <section class="space-y-6" aria-label="Model prices">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="text-sm text-muted">{{ scopeDescription }}</p>
      <UButton v-if="canEdit" icon="i-lucide-plus" label="New override" @click="openNewOverride" />
    </div>

    <UAlert
      v-if="savedNotice && !overrideModalOpen"
      color="success"
      variant="soft"
      icon="i-lucide-circle-check"
      :title="savedNotice"
      close
      role="status"
      @update:open="savedNotice = ''"
    />

    <UAlert
      v-if="pricesQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Model prices failed to load"
      :description="pricesQuery.error.value?.message"
      role="alert"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => pricesQuery.refetch() }]"
    />

    <!-- Effective prices per Profile -->
    <section class="space-y-3" aria-label="Effective prices by Profile">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 class="text-base font-semibold m-0">Effective prices by Profile</h2>
        <span class="text-xs text-muted">USD per 1M tokens</span>
      </div>

      <UAlert
        v-if="profilesQuery.isError.value"
        color="warning"
        variant="soft"
        icon="i-lucide-triangle-alert"
        title="Model Profiles failed to load"
        :description="profilesQuery.error.value?.message"
        role="alert"
        :actions="[{ label: 'Retry', color: 'warning', variant: 'soft', onClick: () => profilesQuery.refetch() }]"
      />

      <div
        v-else-if="profilesQuery.isPending.value || (profiles.length > 0 && profilePriceShowsQuery.isPending.value)"
        class="space-y-2"
        aria-label="Loading Profile prices"
        aria-busy="true"
      >
        <USkeleton v-for="index in 2" :key="index" class="h-20" />
      </div>

      <div v-else-if="profiles.length === 0" class="kitman-empty-ledger" role="status">
        <div>
          <UIcon name="i-lucide-sliders-horizontal" />
          <strong>No Model Profiles yet</strong>
          <p>Create a Model Profile to inspect its effective price and field layers here.</p>
        </div>
      </div>

      <div v-else class="kitman-resource-ledger">
        <article
          v-for="profile in profiles"
          :key="profile.id"
          class="kitman-resource-row"
          :data-price-profile="profile.name"
        >
          <span class="kitman-resource-mark" aria-hidden="true">{{ profileMarks.get(profile.name) }}</span>
          <div class="kitman-resource-copy">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="kitman-resource-title m-0">{{ profile.name }}</h3>
              <UBadge :color="profile.owner.teamId ? 'primary' : 'neutral'" variant="subtle" size="xs">
                {{ profile.owner.teamId ? 'Team' : 'Workspace' }}
              </UBadge>
              <span class="text-xs text-muted">{{ harnessLabel(profile.harness) }} · {{ profile.model }}</span>
            </div>

            <p v-if="profileErrorOf(profile)" class="mt-2 text-xs text-error" role="alert">
              {{ profileErrorOf(profile) }}
            </p>

            <div v-else class="kitman-resource-facts mt-2">
              <span
                v-for="tokenClass in modelPriceTokenClasses"
                :key="tokenClass"
                class="kitman-resource-fact inline-flex flex-wrap items-center gap-1.5"
                :data-price-field="tokenClass"
              >
                {{ modelPriceTokenClassLabel(tokenClass) }}
                <strong>{{ formatUsdPerMillion(profileShowOf(profile)?.effective[tokenClass]?.usdPerMillion) }}</strong>
                <UBadge
                  v-if="profileShowOf(profile)?.effective[tokenClass]"
                  :color="modelPriceLayerColor(profileShowOf(profile)!.effective[tokenClass]!.layer)"
                  variant="subtle"
                  size="xs"
                >
                  {{ modelPriceLayerLabel(profileShowOf(profile)!.effective[tokenClass]!.layer) }}
                </UBadge>
                <UBadge v-else color="neutral" variant="outline" size="xs">Unset</UBadge>
              </span>
            </div>
          </div>

          <div class="kitman-resource-actions">
            <UButton
              v-if="canEdit"
              icon="i-lucide-pencil"
              label="Override"
              size="xs"
              color="neutral"
              variant="outline"
              @click="openProfileOverride(profile, $event)"
            />
            <UButton
              icon="i-lucide-history"
              label="History"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="openHistory({
                model: profile.model,
                harness: profile.harness,
                profile: profile.name,
                ownerTeamId: teamId,
                ownerLabel
              }, $event)"
            />
          </div>
        </article>
      </div>
    </section>

    <!-- Active overrides -->
    <section class="space-y-3" aria-label="Active price overrides">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 class="text-base font-semibold m-0">Active overrides</h2>
        <span class="text-xs text-muted">{{ activeOverrides.length }} active</span>
      </div>

      <UAlert
        v-if="overriddenModelErrors.length > 0"
        color="warning"
        variant="soft"
        icon="i-lucide-triangle-alert"
        title="Some active overrides failed to load"
        :description="overriddenModelErrors.map(entry => `${entry.model}: ${entry.message}`).join(' · ')"
        role="alert"
        :actions="[{ label: 'Retry', color: 'warning', variant: 'soft', onClick: () => overriddenModelShowsQuery.refetch() }]"
      />

      <div v-if="overridesLoading" class="space-y-2" aria-label="Loading active overrides" aria-busy="true">
        <USkeleton class="h-16" />
      </div>

      <div
        v-else-if="activeOverrides.length === 0 && overriddenModelErrors.length === 0"
        class="kitman-empty-ledger"
        role="status"
      >
        <div>
          <UIcon name="i-lucide-layers" />
          <strong>No active overrides</strong>
          <p>All models currently resolve directly from Kitman’s shipped price catalogue.</p>
        </div>
      </div>

      <div v-else-if="activeOverrides.length > 0" class="kitman-resource-ledger">
        <article
          v-for="override in activeOverrides"
          :key="override.id"
          class="kitman-resource-row"
          :data-price-override="override.id"
        >
          <span class="kitman-resource-mark" aria-hidden="true">{{ override.profileId ? 'PR' : 'MD' }}</span>
          <div class="kitman-resource-copy">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="kitman-resource-title m-0">{{ overrideTargetLabel(override) }}</h3>
              <UBadge :color="override.owner.teamId ? 'primary' : 'neutral'" variant="subtle" size="xs">
                {{ overrideScopeLabel(override) }}
              </UBadge>
              <span class="text-xs text-muted">{{ overrideHarnessLabel(override.harness) }}</span>
              <span class="text-xs text-muted">r{{ override.revision }}</span>
              <span class="text-xs text-muted"><CommonTimestamp :at="override.updatedAt" /></span>
            </div>

            <div class="kitman-resource-facts mt-2">
              <span
                v-for="tokenClass in modelPriceTokenClasses"
                :key="tokenClass"
                class="kitman-resource-fact"
              >
                {{ modelPriceTokenClassLabel(tokenClass) }}
                <strong>{{ override.prices[tokenClass] !== undefined ? formatUsdPerMillion(override.prices[tokenClass]) : 'Inherits' }}</strong>
              </span>
            </div>
          </div>

          <div class="kitman-resource-actions">
            <UButton
              v-if="canEdit && isOverrideEditableInOwner(override, teamId)"
              icon="i-lucide-pencil"
              label="Edit"
              size="xs"
              color="neutral"
              variant="outline"
              @click="openEditOverride(override, $event)"
            />
            <UButton
              icon="i-lucide-history"
              label="History"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="openHistory({
                model: override.model,
                ...(override.harness ? { harness: override.harness } : undefined),
                ...(override.profileName ? { profile: override.profileName } : undefined),
                ownerTeamId: override.owner.teamId ?? '',
                ownerLabel: override.owner.teamId ? (teamName ? `Team ${teamName}` : 'this Team') : 'the Workspace'
              }, $event)"
            />
          </div>
        </article>
      </div>
    </section>

    <!-- Catalogue -->
    <section class="space-y-3" aria-label="Model price catalogue">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 class="text-base font-semibold m-0">Catalogue</h2>
        <span v-if="pricesQuery.data.value" class="text-xs text-muted">
          Version {{ pricesQuery.data.value.catalogueVersion }} · USD per 1M tokens
        </span>
      </div>

      <div v-if="pricesQuery.isPending.value" class="space-y-2" aria-label="Loading model price catalogue" aria-busy="true">
        <USkeleton v-for="index in 3" :key="index" class="h-20" />
      </div>

      <div
        v-else-if="!pricesQuery.isError.value && catalogueItems.length === 0"
        class="kitman-empty-ledger"
        role="status"
      >
        <div>
          <UIcon name="i-lucide-book-open" />
          <strong>No catalogue entries</strong>
          <p>Kitman’s model price catalogue is empty.</p>
        </div>
      </div>

      <div v-else-if="!pricesQuery.isError.value" class="kitman-resource-ledger">
        <article
          v-for="item in catalogueItems"
          :key="item.id ?? `${item.harness}:${item.model}`"
          class="kitman-resource-row"
          :data-price-catalogue="item.id ?? `${item.harness}:${item.model}`"
        >
          <span class="kitman-resource-mark" aria-hidden="true">
            {{ catalogueMarks.get(item.id ?? `${item.harness}/${item.model}`) }}
          </span>
          <div class="kitman-resource-copy">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="kitman-resource-title m-0">{{ item.model }}</h3>
              <UBadge color="neutral" variant="subtle" size="xs">{{ overrideHarnessLabel(item.harness) }}</UBadge>
              <UBadge v-if="item.hasOverrides && item.id" color="info" variant="subtle" size="xs">Overridden</UBadge>
              <UBadge v-else-if="!item.id" color="warning" variant="subtle" size="xs">Custom override</UBadge>
            </div>

            <div class="kitman-resource-facts mt-2">
              <span
                v-for="tokenClass in modelPriceTokenClasses"
                :key="tokenClass"
                class="kitman-resource-fact inline-flex flex-wrap items-center gap-1.5"
              >
                {{ modelPriceTokenClassLabel(tokenClass) }}
                <strong>{{ formatUsdPerMillion(item.effective[tokenClass]?.usdPerMillion) }}</strong>
                <UBadge
                  v-if="item.effective[tokenClass]"
                  :color="modelPriceLayerColor(item.effective[tokenClass]!.layer)"
                  variant="subtle"
                  size="xs"
                >
                  {{ modelPriceLayerLabel(item.effective[tokenClass]!.layer) }}
                </UBadge>
              </span>
            </div>

            <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
              <span v-if="item.asOf">As of <strong>{{ item.asOf }}</strong></span>
              <span v-if="item.source">
                Source:
                <a
                  v-if="isSafeHttpUrl(item.source)"
                  :href="item.source"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="underline hover:text-default"
                >
                  {{ modelPriceSourceLabel(item.source) }}
                </a>
                <span v-else>{{ item.source }}</span>
              </span>
              <span v-if="item.hasOverrides && catalogueListPrices(item.harness, item.model)">
                List:
                {{ formatUsdPerMillion(catalogueListPrices(item.harness, item.model)?.input) }} /
                {{ formatUsdPerMillion(catalogueListPrices(item.harness, item.model)?.output) }} /
                {{ formatUsdPerMillion(catalogueListPrices(item.harness, item.model)?.cache) }}
              </span>
            </div>
          </div>

          <div class="kitman-resource-actions">
            <UButton
              v-if="canEdit"
              icon="i-lucide-pencil"
              :label="editableCatalogueOverrideOf(item) ? 'Edit override' : 'Override'"
              size="xs"
              color="neutral"
              variant="outline"
              @click="openCatalogueOverride(item, $event)"
            />
            <UButton
              icon="i-lucide-history"
              label="History"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="openHistory({
                model: item.model,
                ...(item.harness !== 'any' ? { harness: item.harness } : undefined),
                ownerTeamId: teamId,
                ownerLabel
              }, $event)"
            />
          </div>
        </article>
      </div>
    </section>

    <ModelPriceOverrideModal
      v-model:open="overrideModalOpen"
      :workspace-id="workspaceId"
      :team-id="teamId"
      :team-name="teamName"
      :target="overrideTarget"
      :profiles="profiles"
      @saved="onOverrideSaved"
      @after-leave="restoreOverrideFocus"
    />

    <ModelPriceHistoryModal
      v-model:open="historyModalOpen"
      :workspace-id="workspaceId"
      :target="historyTarget"
      @after-leave="restoreHistoryFocus"
    />
  </section>
</template>
