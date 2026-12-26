<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { RunStartPreview } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { readValue, readView } from '~/utils/kitman-atoms'
import { defaultRunTeam, loopOption, newRunPlaceholder, newRunStart } from '~/utils/new-run'
import { launchFormFields, launchFormInput, type LaunchFormField } from '~/utils/run-launch-form'
import { previewTaskRunAtom, startRunAtom, taskLoopsAtom } from '~/utils/task-atoms'
import { reusedDescription } from '~/utils/task-runs'
import { teamsAtom } from '~/utils/team-atoms'

/** `loop`: the Loop it opens on. `teamId`: the Team its Task is filed in at first; the person can choose another. */
const props = defineProps<{ workspaceId: string; teamId?: string | undefined; loop?: string | undefined }>()

const open = defineModel<boolean>('open', { required: true })

const words = ref('')

const loop = ref(props.loop ?? '')

const teamId = ref<string | undefined>(props.teamId)

const repoBindingId = ref('')

const rules = ref('')

const moreOptions = ref(false)

const errors = ref<{ readonly words?: string; readonly loop?: string }>({})

const preview = ref<RunStartPreview>()

const fields = ref<LaunchFormField[]>([])

const failure = ref('')

const blocked = ref(false)

const anyway = ref(false)

const loops = useAtomValue(() => taskLoopsAtom(props.workspaceId)(teamId.value ?? ''))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const repoBindings = useRepoBindingsQuery(toRef(props, 'workspaceId'))

const loopItems = computed(() => (readValue(readView(loops.value))?.items ?? []).map(loopOption))

const teamList = computed(() => readValue(readView(teams.value))?.items ?? [])

const teamItems = computed(() => teamList.value.map(team => ({ label: `${team.name} (${team.key})`, value: team.id })))

const lastTeamId = useLocalStorage<string | undefined>(`kitman:new-run-team:${props.workspaceId}`, undefined)

const placeholder = computed(() => newRunPlaceholder(teamList.value.find(team => team.id === teamId.value)?.key))

watch(
  loopItems,
  items => {
    if (loop.value === '' && items[0] !== undefined) loop.value = items[0].value
  },
  { immediate: true }
)

watch(
  teamList,
  list => {
    teamId.value ??= defaultRunTeam({ pageTeamId: props.teamId, lastTeamId: lastTeamId.value, teams: list })
  },
  { immediate: true }
)

watch([words, loop], () => {
  errors.value = {}
})

const constraints = () => {
  const lines = rules.value
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')

  return lines.length === 0 ? undefined : { constraints: lines }
}

const launch = computed(() => {
  const made = newRunStart({ workspaceId: props.workspaceId, words: words.value, loop: loop.value, teamId: teamId.value })

  if (!made.ok) return made

  const context = {
    ...(teamId.value ? { teamId: teamId.value } : undefined),
    ...(repoBindingId.value ? { repoBindingId: repoBindingId.value } : undefined)
  }

  return { ...made, start: { ...made.start, ...(Object.keys(context).length > 0 ? { context } : undefined) } }
})

const previewRun = useAtomAction(previewTaskRunAtom)

const startRun = useAtomAction(startRunAtom)

watchDebounced(
  launch,
  async made => {
    if (!made.ok) {
      preview.value = undefined
      fields.value = []

      return
    }

    if (!(await previewRun.run(made.start)) || previewRun.value.value === undefined) return

    const previewed = previewRun.value.value

    preview.value = previewed
    fields.value = launchFormFields(
      RuntimeType.toJsonObject(previewed.inputSchema),
      RuntimeType.toJsonObject(previewed.input)
    ).filter(field => previewed.missing.includes(field.name))
  },
  { debounce: 400 }
)

const missing = computed(() => {
  const filled = new Set(fields.value.filter(field => field.value.trim() !== '').map(field => field.name))

  return (preview.value?.missing ?? []).filter(field => !filled.has(field))
})

const toast = useToast()

const startAnyway = async () => {
  anyway.value = true
  await start()
  anyway.value = false
}

/** Starts a second Run beside the one a start found already going, as asked. */
async function startFresh(payload: Parameters<typeof startRun.run>[0]) {
  if (!(await startRun.run(payload))) {
    const blocked = startRun.failureTag.value === 'task_blocked'

    toast.add({
      title: 'The Run could not start',
      description: startRun.failure.value,
      color: blocked ? 'warning' : 'error',
      icon: blocked ? 'i-lucide-hourglass' : 'i-lucide-circle-alert',
      ...(blocked
        ? { actions: [{ label: 'Start anyway', onClick: () => void startFresh({ ...payload, overrideBlockers: true }) }] }
        : undefined)
    })

    return
  }

  const started = startRun.value.value

  if (started === undefined) return

  toast.add({ title: 'Run started', color: 'success', icon: 'i-lucide-play' })
  await navigateTo(`/runs/${encodeURIComponent(started.run.id)}`)
}

async function start() {
  blocked.value = false

  const made = launch.value

  if (!made.ok) {
    errors.value = made.errors

    return
  }

  const input = launchFormInput(fields.value)

  if (!input.ok) {
    failure.value = `${input.field} is not a valid value.`

    return
  }

  failure.value = ''

  const overrideBlockers = anyway.value ? { overrideBlockers: true } : undefined

  const payload = { ...made.start, input: input.input, ...constraints(), ...overrideBlockers }

  if (!(await startRun.run(payload))) {
    failure.value = startRun.failure.value
    blocked.value = startRun.failureTag.value === 'task_blocked'

    return
  }

  const started = startRun.value.value

  if (started === undefined) return

  const team = teamList.value.find(item => item.id === teamId.value)

  if (team !== undefined) lastTeamId.value = team.id

  toast.add({
    ...(started.reused === true
      ? {
          title: `${started.task?.taskKey ?? 'Its Task'} already has this Loop running`,
          description: reusedDescription(started.run.id)
        }
      : {
          title: 'Run started',
          description:
            started.task === undefined || made.start.task !== undefined
              ? undefined
              : `${started.task.taskKey} was filed for it${team === undefined ? '' : ` in ${team.name}`}.`
        }),
    color: 'success',
    icon: 'i-lucide-play',
    ...(started.reused === true
      ? { actions: [{ label: 'Start a fresh one', onClick: () => void startFresh({ ...payload, fresh: true }) }] }
      : undefined)
  })
  open.value = false
  words.value = ''
  await navigateTo(`/runs/${encodeURIComponent(started.run.id)}`)
}
</script>

<template>
  <UModal v-model:open="open" title="New run" description="Say what the Run should do, and pick the Loop to run.">
    <template #body>
      <form id="new-run-form" class="space-y-4" novalidate @submit.prevent="start">
        <UFormField
          label="What should it do?"
          name="run-words"
          required
          :error="errors.words"
          help="Begin with a Task key to run on that Task. Otherwise Kitman files a Task for the Run."
        >
          <UTextarea
            v-model="words"
            autofocus
            :rows="3"
            autoresize
            class="w-full"
            maxlength="4000"
            :placeholder="placeholder"
          />
        </UFormField>
        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField label="Loop" name="run-loop" required :error="errors.loop">
            <USelect v-model="loop" :items="loopItems" class="w-full" placeholder="Choose a Loop" />
          </UFormField>
          <UFormField label="Team" name="run-team" help="Where a Task filed for the Run goes.">
            <USelect v-model="teamId" :items="teamItems" class="w-full" />
          </UFormField>
        </div>
        <UCollapsible v-model:open="moreOptions">
          <UButton
            label="More options"
            color="neutral"
            variant="link"
            :trailing-icon="moreOptions ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
            class="px-0"
          />
          <template #content>
            <div class="space-y-4 pt-3">
              <UFormField label="Repository" name="run-repository" help="Left empty, the Run works in its Team's default repository.">
                <USelect
                  v-model="repoBindingId"
                  :items="(repoBindings.data.value ?? []).map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))"
                  class="w-full"
                  placeholder="No repository"
                />
              </UFormField>
              <UFormField label="Rules it must keep" name="run-rules" hint="One per line">
                <UTextarea v-model="rules" :rows="2" autoresize class="w-full" placeholder="e.g. Keep the public API unchanged" />
              </UFormField>
            </div>
          </template>
        </UCollapsible>

        <RunsRunLaunchInputFields v-model:fields="fields" :outcome="preview?.inferred.outcome" />

        <p v-if="missing.length" class="text-sm text-warning" role="status">Still missing: {{ missing.join(', ') }}</p>
        <p v-if="missing.length && preview?.message" class="text-sm text-muted">{{ preview.message }}</p>
        <UAlert
          v-if="failure"
          color="error"
          variant="soft"
          title="The Run did not start"
          :description="failure"
          role="alert"
          :actions="blocked ? [{ label: 'Start anyway', color: 'neutral', variant: 'outline', onClick: startAnyway }] : []"
        />
        <p v-else-if="previewRun.failure.value" class="text-sm text-error" role="status">
          Kitman could not check this Run yet: {{ previewRun.failure.value }}
        </p>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full flex-wrap items-center justify-between gap-3">
        <p class="text-sm text-muted">Runs on any eligible Runner. You own its Questions and result.</p>
        <div class="ms-auto flex gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" :disabled="startRun.pending.value" :title="startRun.pending.value ? 'Wait until the Run starts' : undefined" @click="open = false" />
          <UButton
            type="submit"
            form="new-run-form"
            icon="i-lucide-play"
            label="Start run"
            :disabled="missing.length > 0"
            :title="missing.length > 0 ? `Fill in ${missing.join(', ')} first` : undefined"
            :loading="startRun.pending.value"
          />
        </div>
      </div>
    </template>
  </UModal>
</template>
