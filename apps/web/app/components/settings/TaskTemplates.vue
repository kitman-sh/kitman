<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TaskTemplate } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import TaskLabelChips from '~/components/tasks/TaskLabelChips.vue'
import TaskLabelPicker from '~/components/tasks/TaskLabelPicker.vue'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { labelsAtom } from '~/utils/labels'
import { taskLoopsAtom } from '~/utils/task-atoms'
import {
  createTaskTemplateAtom,
  deleteTaskTemplateAtom,
  taskTemplatesAtom,
  updateTaskTemplateAtom
} from '~/utils/task-templates'
import { taskTypesAtom } from '~/utils/task-types'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{ workspaceId: string }>()

const none = 'none'

const templates = useAtomValue(() => taskTemplatesAtom(props.workspaceId)(''))

const view = computed(() => readView(templates.value))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const types = useAtomValue(() => taskTypesAtom(props.workspaceId))

const loops = useAtomValue(() => taskLoopsAtom(props.workspaceId)(''))

const labels = useAtomValue(() => labelsAtom(props.workspaceId))

const registry = injectRegistry()

const reload = () => registry.refresh(taskTemplatesAtom(props.workspaceId)(''))

const create = useAtomSet(() => createTaskTemplateAtom, { mode: 'promiseExit' })

const update = useAtomSet(() => updateTaskTemplateAtom, { mode: 'promiseExit' })

const remove = useAtomSet(() => deleteTaskTemplateAtom, { mode: 'promiseExit' })

const teamItems = computed(() => [
  { label: 'Every Team', value: none },
  ...(readValue(readView(teams.value))?.items ?? []).map(team => ({ label: team.name, value: team.id }))
])

const typeItems = computed(() => [
  { label: 'Workspace default', value: none },
  ...(readValue(readView(types.value))?.items ?? []).map(type => ({ label: type.name, value: type.id }))
])

const loopItems = computed(() => [
  { label: 'No Loop', value: none },
  ...(readValue(readView(loops.value))?.items ?? []).map(loop => ({ label: loop.title, value: loop.id }))
])

const allLabels = computed(() => readValue(readView(labels.value))?.items ?? [])

const named = (items: readonly { readonly label: string; readonly value: string }[], value: string | undefined) =>
  items.find(item => item.value === (value ?? none))?.label

type Draft = {
  name: string
  teamId: string
  typeId: string
  loop: string
  body: string
  criteria: string
  labelIds: string[]
}

const blank = (): Draft => ({ name: '', teamId: none, typeId: none, loop: none, body: '', criteria: '', labelIds: [] })

/** The template being edited; `id` is absent while adding one. */
const editing = ref<{ readonly id?: string; readonly draft: Draft }>()

const editorOpen = computed({
  get: () => editing.value !== undefined,
  set: value => {
    if (!value) editing.value = undefined
  }
})

const nameError = ref<string>()

const saveError = ref('')

const saving = ref(false)

const startAdding = () => {
  nameError.value = undefined
  saveError.value = ''
  editing.value = { draft: blank() }
}

const startEditing = (template: TaskTemplate) => {
  nameError.value = undefined
  saveError.value = ''
  editing.value = {
    id: template.id,
    draft: {
      name: template.name,
      teamId: template.teamId ?? none,
      typeId: template.typeId ?? none,
      loop: template.loop ?? none,
      body: template.body,
      criteria: template.acceptanceCriteria.join('\n'),
      labelIds: [...template.labelIds]
    }
  }
}

const draftLabels = computed(() => allLabels.value.filter(label => editing.value?.draft.labelIds.includes(label.id)))

const chosen = (value: string) => (value === none ? undefined : value)

const save = async () => {
  const current = editing.value

  if (current === undefined || saving.value) return

  const { draft } = current
  const name = draft.name.trim()

  if (name === '') {
    nameError.value = 'Give the template a name'

    return
  }

  const fields = {
    name,
    body: draft.body.trim(),
    acceptanceCriteria: draft.criteria
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== ''),
    labelIds: draft.labelIds
  }

  const [teamId, typeId, loop] = [chosen(draft.teamId), chosen(draft.typeId), chosen(draft.loop)]

  saving.value = true

  const exit =
    current.id === undefined
      ? await create({
          workspaceId: props.workspaceId,
          template: {
            ...fields,
            ...(teamId === undefined ? undefined : { teamId }),
            ...(typeId === undefined ? undefined : { typeId }),
            ...(loop === undefined ? undefined : { loop })
          }
        })
      : await update({
          workspaceId: props.workspaceId,
          templateId: current.id,
          template: { ...fields, teamId: teamId ?? null, typeId: typeId ?? null, loop: loop ?? null }
        })

  saving.value = false

  if (Exit.isFailure(exit)) {
    saveError.value = failureMessage(exit.cause)

    return
  }

  editing.value = undefined
}

const error = ref('')

const destroy = async (template: TaskTemplate) => {
  const exit = await remove({ workspaceId: props.workspaceId, templateId: template.id })

  error.value = Exit.isFailure(exit) ? failureMessage(exit.cause) : ''
}
</script>

<template>
  <div>
    <div v-if="view.state === 'loading'" class="space-y-2" role="status" aria-label="Reading the Task templates">
      <USkeleton v-for="index in 2" :key="index" class="h-9" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Task templates could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <template v-else>
      <p v-if="view.value.items.length === 0" class="text-sm text-muted">
        No templates yet. A template fills in a new Task's Type, Loop, description, acceptance criteria and Labels.
      </p>
      <ul v-else class="kitman-settings-list" aria-label="Task templates">
        <li v-for="template in view.value.items" :key="template.id" class="flex flex-wrap items-center gap-3 py-2">
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium text-highlighted">{{ template.name }}</p>
            <p class="truncate text-xs text-muted">
              {{ named(teamItems, template.teamId) }} · {{ named(typeItems, template.typeId) }}
              <template v-if="template.loop"> · {{ named(loopItems, template.loop) ?? template.loop }}</template>
            </p>
          </div>
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            label="Edit"
            :aria-label="`Edit ${template.name}`"
            @click="startEditing(template)"
          />
          <CommonConfirmAction
            label="Delete"
            :aria-label="`Delete ${template.name}`"
            :confirm-label="`Delete ${template.name}`"
            note="Tasks already made from it keep their fields."
            @confirm="destroy(template)"
          />
        </li>
      </ul>
      <UButton class="mt-3" label="Add template" size="sm" variant="soft" icon="i-lucide-plus" @click="startAdding" />
    </template>
    <UAlert v-if="error" class="mt-3" color="error" variant="soft" title="Not deleted" :description="error" role="alert" />

    <UModal
      v-model:open="editorOpen"
      :title="editing?.id === undefined ? 'New template' : 'Edit template'"
      description="Changing a template never changes the Tasks already made from it."
    >
      <template #body>
        <form v-if="editing" id="task-template-form" class="space-y-4" novalidate @submit.prevent="save">
          <UAlert v-if="saveError" color="error" variant="soft" title="Not saved" :description="saveError" role="alert" />
          <UFormField label="Name" name="template-name" required :error="nameError">
            <UInput v-model="editing.draft.name" autofocus maxlength="80" class="w-full" @update:model-value="nameError = undefined" />
          </UFormField>
          <div class="grid gap-4 sm:grid-cols-3">
            <UFormField label="Offered in" name="template-team">
              <USelect v-model="editing.draft.teamId" :items="teamItems" class="w-full" />
            </UFormField>
            <UFormField label="Type" name="template-type">
              <USelect v-model="editing.draft.typeId" :items="typeItems" class="w-full" />
            </UFormField>
            <UFormField label="Loop" name="template-loop">
              <USelect v-model="editing.draft.loop" :items="loopItems" class="w-full" />
            </UFormField>
          </div>
          <UFormField label="Description" name="template-body" hint="Markdown">
            <UTextarea v-model="editing.draft.body" :rows="3" autoresize class="w-full" />
          </UFormField>
          <UFormField label="Acceptance criteria" name="template-criteria" hint="One per line">
            <UTextarea v-model="editing.draft.criteria" :rows="2" autoresize class="w-full" />
          </UFormField>
          <UFormField label="Labels" name="template-labels">
            <TaskLabelPicker
              :workspace-id="workspaceId"
              :labels="draftLabels"
              aria-label="Labels"
              class="w-full"
              @change="picked => editing && (editing.draft.labelIds = picked.map(label => label.id))"
            >
              <TaskLabelChips v-if="draftLabels.length > 0" :labels="draftLabels" />
              <span v-else class="text-sm text-muted">No labels</span>
            </TaskLabelPicker>
          </UFormField>
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" :disabled="saving" :title="saving ? 'Wait until the template is saved' : undefined" @click="editorOpen = false" />
          <UButton type="submit" form="task-template-form" label="Save template" :loading="saving" />
        </div>
      </template>
    </UModal>
  </div>
</template>
