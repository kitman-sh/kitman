<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import type { TaskLaunchAsk } from '~/composables/use-task-run-start'
import { launchFormFields, launchFormInput, type LaunchFormField } from '~/utils/run-launch-form'
import type { LaunchFilled } from '~/utils/task-runs'

const props = defineProps<{
  workspaceId: string
  ask: TaskLaunchAsk
  /** Starts the Run; resolves to why it was refused, if it was. */
  send: (filled: LaunchFilled) => Promise<string | undefined>
}>()

const open = defineModel<boolean>('open', { required: true })

const needsRepository = computed(() => props.ask.preview.missing.includes('repository'))

const repoBindings = useRepoBindingsQuery(toRef(props, 'workspaceId'))

const repoBindingId = ref('')

watch(
  () => repoBindings.data.value,
  bindings => {
    const teamRepository = bindings?.find(binding => binding.teamId === props.ask.task.team.id)

    repoBindingId.value = (teamRepository ?? bindings?.[0])?.id ?? ''
  },
  { immediate: true }
)

/** The Task and the Repository select fill these. */
const inferredFields = new Set(['taskId', 'repoBindingId'])

const fields = ref<LaunchFormField[]>(
  launchFormFields(
    RuntimeType.toJsonObject(props.ask.preview.inputSchema),
    RuntimeType.toJsonObject(props.ask.preview.input)
  ).filter(field => !inferredFields.has(field.name))
)

const missing = computed(() => {
  const filled = new Set(fields.value.filter(field => field.value.trim() !== '').map(field => field.name))

  if (repoBindingId.value !== '') filled.add('repository')

  return props.ask.preview.missing.filter(field => !filled.has(field))
})

const error = ref('')

const sending = ref(false)

async function submit() {
  const input = launchFormInput(fields.value)

  if (!input.ok) {
    error.value = `${input.field} is not a valid value.`

    return
  }

  sending.value = true
  error.value = ''

  const refused = await props.send({
    ...(needsRepository.value ? { context: { repoBindingId: repoBindingId.value } } : undefined),
    input: input.input
  })

  sending.value = false

  if (refused !== undefined) error.value = refused
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="`Start ${ask.preview.loop.title} for ${ask.task.key}`"
    description="Kitman could not work out everything this Loop needs. Fill in the rest to start the Run."
  >
    <template #body>
      <form id="task-launch" class="space-y-4" @submit.prevent="submit">
        <template v-if="needsRepository">
          <UFormField label="Repository" required>
            <USkeleton v-if="repoBindings.isPending.value" class="h-8" aria-label="Loading repositories" />
            <p v-else-if="repoBindings.isError.value" class="text-sm text-error" role="alert">
              The Workspace's repositories could not be read.
            </p>
            <p v-else-if="(repoBindings.data.value ?? []).length === 0" class="text-sm text-muted">
              This Workspace has no repository yet.
            </p>
            <USelect
              v-else
              v-model="repoBindingId"
              :items="(repoBindings.data.value ?? []).map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))"
              class="w-full"
            />
          </UFormField>
        </template>

        <RunsRunLaunchInputFields v-model:fields="fields" :outcome="ask.preview.inferred.outcome" />

        <p v-if="missing.length" class="text-sm text-warning" role="status">Still missing: {{ missing.join(', ') }}</p>
        <p v-if="missing.length && ask.preview.message" class="text-sm text-muted">{{ ask.preview.message }}</p>
        <UAlert v-if="error" color="error" variant="soft" title="The Run did not start" :description="error" role="alert" />
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          type="submit"
          form="task-launch"
          icon="i-lucide-play"
          label="Start run"
          :disabled="missing.length > 0"
          :title="missing.length > 0 ? `Fill in ${missing.join(', ')} first` : undefined"
          :loading="sending"
        />
      </div>
    </template>
  </UModal>
</template>
