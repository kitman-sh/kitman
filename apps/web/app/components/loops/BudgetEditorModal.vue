<script setup lang="ts">
import type { Budget, BudgetPeriod } from '@kitman/core'
import { kitmanRequest } from '~/utils/browser-request'
import {
  budgetErrorMessage,
  budgetPeriodOptions,
  draftFromBudget,
  emptyBudgetDraft,
  toBudgetSetPayload,
  validateBudgetDraft,
  type BudgetDraft,
  type BudgetFieldErrors
} from '~/utils/budgets'

const props = defineProps<{
  workspaceId: string
  teamId: string
  teamName?: string | undefined
  budget?: Budget | undefined
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  saved: [result: { readonly budget: Budget; readonly workspaceId: string; readonly teamId: string }]
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const draft = reactive<BudgetDraft>(emptyBudgetDraft())

const submitted = ref(false)

const saving = ref(false)

const saveError = ref('')

const isEditing = computed(() => props.budget !== undefined)

const ownerLabel = computed(() =>
  props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'
)

const dialogTitle = computed(() => (props.budget ? `Edit budget ${props.budget.name}` : 'New budget'))

const dialogDescription = computed(
  () =>
    `Budgets for ${ownerLabel.value} expose budget.<name>.* Facts for Agent Rules. They never stop or delay work by themselves.`
)

const fieldErrors = computed<BudgetFieldErrors>(() => (submitted.value ? validateBudgetDraft(draft) : {}))

watch(
  () => [open.value, props.budget] as const,
  ([isOpen]) => {
    if (!isOpen) return
    Object.assign(draft, draftFromBudget(props.budget))
    submitted.value = false
    saving.value = false
    saveError.value = ''
  },
  { immediate: true }
)

const periodModel = computed<BudgetPeriod>({
  get: () => draft.period,
  set: value => {
    draft.period = value
  }
})

const submit = async () => {
  submitted.value = true
  saveError.value = ''
  const errors = validateBudgetDraft(draft)

  if (Object.keys(errors).length > 0) return

  saving.value = true

  try {
    const payload = toBudgetSetPayload(draft, props.teamId || undefined)

    const saved = await kitmanRequest(
      'setBudget',
      createKitmanClient(apiBaseUrl).setBudget(props.workspaceId, draft.name.trim(), payload)
    )

    emit('saved', { budget: saved, workspaceId: props.workspaceId, teamId: props.teamId })
    open.value = false
  } catch (error) {
    saveError.value = budgetErrorMessage(error, 'Could not save budget.')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="dialogTitle"
    :description="dialogDescription"
    :ui="{ content: 'w-full sm:max-w-lg', footer: 'justify-end gap-2' }"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <form class="space-y-4" @submit.prevent="submit">
        <UAlert
          v-if="saveError"
          color="error"
          variant="soft"
          icon="i-lucide-shield-alert"
          :title="saveError"
          role="alert"
        />

        <UFormField
          label="Name"
          name="name"
          required
          help="Lowercase slug used in rules as budget.<name>.remaining."
        >
          <UInput
            v-model="draft.name"
            placeholder="daily-build"
            :disabled="isEditing || saving"
            :title="isEditing ? 'Budget name cannot be changed after creation.' : undefined"
            class="w-full"
          />
          <template v-if="fieldErrors.name" #error>{{ fieldErrors.name }}</template>
        </UFormField>

        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField
            label="Amount (USD)"
            name="amountUsd"
            required
            help="Must be greater than 0."
          >
            <UInput
              v-model="draft.amountUsd"
              type="number"
              step="any"
              min="0"
              placeholder="25"
              :disabled="saving"
              class="w-full"
            />
            <template v-if="fieldErrors.amountUsd" #error>{{ fieldErrors.amountUsd }}</template>
          </UFormField>

          <UFormField
            label="Period"
            name="period"
            required
            help="Calendar UTC window."
          >
            <USelect
              v-model="periodModel"
              :items="[...budgetPeriodOptions]"
              value-key="value"
              label-key="label"
              :disabled="saving"
              class="w-full"
            />
            <template v-if="fieldErrors.period" #error>{{ fieldErrors.period }}</template>
          </UFormField>
        </div>

        <UFormField
          label="Agent filter (optional)"
          name="agent"
          help="Restrict spend to an Agent family, or check Exact match below."
        >
          <UInput
            v-model="draft.agent"
            placeholder="All agents"
            :disabled="saving"
            class="w-full"
          />
          <template v-if="fieldErrors.agent" #error>{{ fieldErrors.agent }}</template>
        </UFormField>

        <UCheckbox
          v-model="draft.exact"
          label="Exact Agent match only"
          :disabled="saving || draft.agent.trim().length === 0"
        />

        <UFormField
          label="Loop filter (optional)"
          name="loop"
          help="Restrict spend to a single Loop id."
        >
          <UInput
            v-model="draft.loop"
            placeholder="All loops"
            :disabled="saving"
            class="w-full"
          />
          <template v-if="fieldErrors.loop" #error>{{ fieldErrors.loop }}</template>
        </UFormField>
      </form>
    </template>

    <template #footer="{ close }">
      <UButton
        label="Cancel"
        color="neutral"
        variant="outline"
        :disabled="saving"
        :title="saving ? 'Saving budget…' : undefined"
        @click="close"
      />
      <UButton
        label="Save budget"
        icon="i-lucide-check"
        :loading="saving"
        @click="submit"
      />
    </template>
  </UModal>
</template>
