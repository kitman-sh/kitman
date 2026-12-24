<script setup lang="ts">
import type { ModelProvider, ModelTier, RoutingPosture, WorkDomain, WorkspaceModelRoutingPolicy } from '@kitman/core'
import { BrowserRequestError } from '~/utils/browser-request'
import {
  addCustomModelToPolicy,
  availabilityBadge,
  domainFilterItems,
  domainLabel,
  formatRoutingChoice,
  groupModelsByHarness,
  harnessLabel,
  livePreviewCells,
  missingSignInsText,
  normalizeModelRoutingPolicy,
  policiesEqual,
  postureOptions,
  providerOptions,
  removeCustomModelFromPolicy,
  roleLabel,
  RoutingHarnessIds,
  tierOptions,
  toggleHarnessInPolicy,
  toggleModelInPolicy,
  type NormalizedModelRoutingPolicy
} from '~/utils/model-routing'

const props = defineProps<{
  readonly workspaceId: string
  readonly canChange: boolean
}>()

const workspaceId = toRef(props, 'workspaceId')

const routingQuery = useWorkspaceModelRoutingQuery(workspaceId)

const saveMutation = useWorkspaceUpdateMutation(workspaceId)

const toast = useToast()

const serverPolicy = computed(() => normalizeModelRoutingPolicy(routingQuery.data.value?.policy))

const draft = ref<NormalizedModelRoutingPolicy>(normalizeModelRoutingPolicy())

const expandedHarnesses = ref<Readonly<Record<string, boolean>>>({})

const selectedDomain = ref<WorkDomain | 'all'>('frontend')

const customForm = reactive<{
  harness: (typeof RoutingHarnessIds)[number]
  model: string
  provider: ModelProvider
  tier: ModelTier
}>({
  harness: 'claude',
  model: '',
  provider: 'anthropic',
  tier: 'standard'
})

const customFormError = ref('')

const postureItems = [...postureOptions]

const providerItems = [...providerOptions]

const tierItems = [...tierOptions]

const domainItems = [...domainFilterItems]

const harnessFormItems = RoutingHarnessIds.map(harness => ({
  label: harnessLabel(harness),
  value: harness
}))

const resetDraft = () => {
  draft.value = normalizeModelRoutingPolicy(routingQuery.data.value?.policy)
  customFormError.value = ''
  saveMutation.reset()
}

watch(workspaceId, () => {
  expandedHarnesses.value = {}
  resetDraft()
})

watch(
  () => routingQuery.data.value?.policy,
  (next, previous) => {
    if (previous === undefined || policiesEqual(draft.value, normalizeModelRoutingPolicy(previous))) {
      draft.value = normalizeModelRoutingPolicy(next)
    }
  },
  { immediate: true }
)

const loaded = computed(() => routingQuery.data.value !== undefined)

const editable = computed(() => props.canChange && loaded.value)

const dirty = computed(() => loaded.value && !policiesEqual(draft.value, serverPolicy.value))

const posture = computed<RoutingPosture>({
  get: () => draft.value.posture,
  set: value => {
    draft.value = { ...draft.value, posture: value }
  }
})

const crossVendorReview = computed<boolean>({
  get: () => draft.value.crossVendorReview,
  set: value => {
    draft.value = { ...draft.value, crossVendorReview: value }
  }
})

const harnessGroups = computed(() => groupModelsByHarness(draft.value, routingQuery.data.value?.fleet))

const previewCells = computed(() =>
  livePreviewCells(
    draft.value,
    routingQuery.data.value?.fleet,
    routingQuery.data.value?.preview.cells,
    dirty.value,
    selectedDomain.value
  )
)

const isExpanded = (harness: string) => expandedHarnesses.value[harness] === true

const toggleExpanded = (harness: string) => {
  expandedHarnesses.value = { ...expandedHarnesses.value, [harness]: !isExpanded(harness) }
}

const setHarnessEnabled = (harness: string, enabled: boolean) => {
  draft.value = toggleHarnessInPolicy(draft.value, harness, enabled)
}

const setModelEnabled = (modelId: string, enabled: boolean) => {
  draft.value = toggleModelInPolicy(draft.value, modelId, enabled)
}

const addCustomModel = () => {
  customFormError.value = ''
  const result = addCustomModelToPolicy(draft.value, customForm)

  if (!result.ok) {
    customFormError.value = result.error

    return
  }

  draft.value = result.policy
  expandedHarnesses.value = { ...expandedHarnesses.value, [customForm.harness]: true }
  customForm.model = ''
}

const removeCustomModel = (modelId: string) => {
  draft.value = removeCustomModelFromPolicy(draft.value, modelId)
}

const saveReason = computed(() => {
  if (saveMutation.isPending.value) return undefined

  if (!loaded.value) return routingQuery.isError.value ? 'Model routing did not load' : 'Wait for model routing to load'

  return dirty.value ? undefined : 'Change a setting first'
})

const failure = computed(() => {
  const error = saveMutation.error.value

  if (!error) return ''

  if (error instanceof BrowserRequestError && error.status === 403)
    return 'Your role does not allow changing model routing.'

  return 'Model routing was not saved. Your changes are still here; try again.'
})

const savePolicy = async () => {
  if (!dirty.value || !editable.value) return

  const payload: WorkspaceModelRoutingPolicy = {
    posture: draft.value.posture,
    disabledHarnesses: [...draft.value.disabledHarnesses],
    disabledModels: [...draft.value.disabledModels],
    customModels: [...draft.value.customModels],
    overrides: { ...draft.value.overrides },
    crossVendorReview: draft.value.crossVendorReview
  }

  await saveMutation.mutateAsync({ modelRouting: payload }).then(
    () => {
      toast.add({ title: 'Model routing saved', color: 'success', icon: 'i-lucide-check' })
    },
    () => undefined
  )
}
</script>

<template>
  <div class="space-y-8">
    <div v-if="routingQuery.isPending.value" class="space-y-3" aria-label="Loading model routing">
      <USkeleton v-for="item in 3" :key="item" class="h-16 w-full" />
    </div>

    <UAlert
      v-else-if="routingQuery.isError.value && !loaded"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Model routing is unavailable"
      description="Could not load the Workspace model routing policy and live fleet supply."
      role="alert"
    >
      <template #actions>
        <UButton label="Retry" color="error" variant="soft" size="sm" @click="routingQuery.refetch()" />
      </template>
    </UAlert>

    <template v-else>
      <section id="routing-posture" class="kitman-settings-section" aria-labelledby="routing-posture-heading">
        <div class="kitman-settings-section-heading">
          <div>
            <h2 id="routing-posture-heading">Routing posture</h2>
            <p>Controls how Kitman balances model capability and cost across effort levels.</p>
          </div>
          <span v-if="!canChange" class="kitman-settings-explanation">Only admins can change model routing.</span>
        </div>

        <URadioGroup
          v-model="posture"
          :items="postureItems"
          :disabled="!editable"
          value-key="value"
          aria-label="Routing posture"
          class="max-w-2xl"
        />

        <div class="mt-4 max-w-2xl">
          <USwitch
            v-model="crossVendorReview"
            :disabled="!editable"
            label="Cross-vendor review"
            description="Among models of the same tier, reviewers and Oversight judges prefer a different provider than the one that wrote the change."
          />
        </div>
      </section>

      <section id="routing-harnesses" class="kitman-settings-section" aria-labelledby="routing-harnesses-heading">
        <div class="kitman-settings-section-heading">
          <div>
            <h2 id="routing-harnesses-heading">Harnesses and models</h2>
            <p>
              Toggle harnesses or individual models across this Workspace.
              <template v-if="routingQuery.data.value">
                {{ routingQuery.data.value.fleet.onlineRunnerCount }}
                {{ routingQuery.data.value.fleet.onlineRunnerCount === 1 ? 'online Runner' : 'online Runners' }}
                reporting.
              </template>
            </p>
          </div>
        </div>

        <ul class="kitman-settings-list" aria-label="Harnesses">
          <li v-for="group in harnessGroups" :key="group.harness" class="flex-col items-stretch gap-3">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div class="flex flex-wrap items-center gap-2">
                <UButton
                  :icon="isExpanded(group.harness) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  :aria-expanded="isExpanded(group.harness)"
                  :aria-label="`Toggle ${group.label} models`"
                  @click="toggleExpanded(group.harness)"
                />
                <strong>{{ group.label }}</strong>
                <UBadge
                  :color="group.onlineRunnerCount > 0 ? 'success' : 'neutral'"
                  variant="subtle"
                  size="sm"
                  :label="`${group.onlineRunnerCount} online ${group.onlineRunnerCount === 1 ? 'Runner' : 'Runners'}`"
                />
                <span class="text-xs text-muted">
                  {{ group.models.filter(item => item.enabled).length }} / {{ group.models.length }} models enabled
                </span>
              </div>
              <USwitch
                :model-value="group.enabled"
                :disabled="!editable"
                :aria-label="`Enable ${group.label}`"
                @update:model-value="value => setHarnessEnabled(group.harness, value)"
              />
            </div>

            <div v-if="isExpanded(group.harness)" class="space-y-2 border-t border-default pt-3 pl-7">
              <p v-if="group.models.length === 0" class="text-xs text-muted">
                No models catalogued for {{ group.label }}. Add a custom model below to route to it.
              </p>
              <div
                v-for="item in group.models"
                :key="item.entry.id"
                class="flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium">{{ item.entry.label ?? item.entry.model }}</span>
                  <code class="text-xs text-muted">{{ item.entry.model }}</code>
                  <UBadge color="neutral" variant="subtle" size="xs" :label="item.entry.provider" />
                  <UBadge color="neutral" variant="outline" size="xs" :label="item.entry.tier" />
                  <UBadge v-if="item.isCustom" color="info" variant="subtle" size="xs" label="Custom" />
                </div>
                <div class="flex items-center gap-2">
                  <UButton
                    v-if="item.isCustom && editable"
                    icon="i-lucide-trash-2"
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    :aria-label="`Remove custom model ${item.entry.id}`"
                    @click="removeCustomModel(item.entry.id)"
                  />
                  <USwitch
                    :model-value="item.enabled"
                    :disabled="!editable || !group.enabled"
                    :aria-label="`Enable ${item.entry.id}`"
                    @update:model-value="value => setModelEnabled(item.entry.id, value)"
                  />
                </div>
              </div>
            </div>
          </li>
        </ul>

        <form v-if="canChange" class="mt-4 rounded-md border border-default p-4" @submit.prevent="addCustomModel">
          <h3 class="text-sm font-semibold">Add custom model</h3>
          <p class="mt-1 text-xs text-muted">
            Register a newly released or BYO model (for example via OpenRouter or Pi) so the dynamic router can score it.
          </p>
          <div class="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <UFormField label="Harness" name="custom-harness">
              <USelect v-model="customForm.harness" :items="harnessFormItems" :disabled="!editable" class="w-full" />
            </UFormField>
            <UFormField label="Model ID" name="custom-model">
              <UInput
                v-model="customForm.model"
                placeholder="e.g. openrouter/qwen-3-coder"
                :disabled="!editable"
                autocapitalize="none"
                spellcheck="false"
                class="w-full"
              />
            </UFormField>
            <UFormField label="Provider" name="custom-provider">
              <USelect v-model="customForm.provider" :items="providerItems" :disabled="!editable" class="w-full" />
            </UFormField>
            <UFormField label="Tier" name="custom-tier">
              <USelect v-model="customForm.tier" :items="tierItems" :disabled="!editable" class="w-full" />
            </UFormField>
          </div>
          <p v-if="customFormError" role="alert" class="mt-2 text-xs text-error">{{ customFormError }}</p>
          <div class="mt-3">
            <UButton
              type="submit"
              label="Add custom model"
              icon="i-lucide-plus"
              color="neutral"
              variant="outline"
              size="sm"
              :disabled="!editable"
              :title="editable ? undefined : 'Only Workspace owners and admins can add custom models'"
            />
          </div>
        </form>
      </section>

      <UAlert v-if="failure" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="failure" role="alert" />

      <div v-if="canChange" class="flex items-center gap-2">
        <UButton
          label="Save routing"
          :loading="saveMutation.isPending.value"
          :disabled="saveReason !== undefined"
          :title="saveReason"
          @click="savePolicy"
        />
        <UButton
          label="Discard changes"
          color="neutral"
          variant="ghost"
          :disabled="!dirty || saveMutation.isPending.value"
          :title="saveMutation.isPending.value ? 'Saving changes' : dirty ? undefined : 'No unsaved changes'"
          @click="resetDraft"
        />
      </div>

      <section id="routing-preview" class="kitman-settings-section" aria-labelledby="routing-preview-heading">
        <div class="kitman-settings-section-heading">
          <div>
            <h2 id="routing-preview-heading">Live routing preview</h2>
            <p>
              Resolved primary model, fallback chain, and fleet availability for each role.
              <span v-if="dirty" class="text-warning">Showing unsaved changes.</span>
            </p>
          </div>
          <UFormField label="Domain" name="preview-domain" class="min-w-44">
            <USelect
              v-model="selectedDomain"
              :items="domainItems"
              aria-label="Filter routing preview by domain"
              class="w-full"
            />
          </UFormField>
        </div>

        <div class="overflow-x-auto rounded-md border border-default">
          <table class="w-full border-collapse text-left text-sm">
            <thead>
              <tr class="border-b border-default text-xs text-muted">
                <th class="px-3 py-2 font-medium">Role</th>
                <th v-if="selectedDomain === 'all'" class="px-3 py-2 font-medium">Domain</th>
                <th class="px-3 py-2 font-medium">#1 Choice</th>
                <th class="px-3 py-2 font-medium">Fallback chain</th>
                <th class="px-3 py-2 font-medium">Fleet availability</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="cell in previewCells"
                :key="`${cell.role}:${cell.domain}`"
                class="border-b border-default last:border-b-0"
              >
                <td class="px-3 py-2 font-medium">{{ roleLabel(cell.role) }}</td>
                <td v-if="selectedDomain === 'all'" class="px-3 py-2 text-muted">{{ domainLabel(cell.domain) }}</td>
                <td class="px-3 py-2 font-mono text-xs">{{ cell.choices.length === 0 ? 'None' : formatRoutingChoice(cell.primary) }}</td>
                <td class="px-3 py-2 font-mono text-xs text-muted">
                  <template v-if="cell.choices.length > 1">
                    {{ cell.choices.slice(1, 4).map(formatRoutingChoice).join(' → ') }}
                  </template>
                  <template v-else>—</template>
                </td>
                <td class="px-3 py-2">
                  <UBadge
                    :color="availabilityBadge(cell.availability).color"
                    variant="subtle"
                    size="sm"
                    :label="availabilityBadge(cell.availability).label"
                  />
                  <p v-if="missingSignInsText(cell) !== undefined" class="mt-1 text-xs text-muted">
                    {{ missingSignInsText(cell) }}
                  </p>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>
