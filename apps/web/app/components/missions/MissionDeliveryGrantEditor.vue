<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { AsyncResult, Atom, useAtomValue } from '@effect/atom-vue'
import { DeployTargetName } from '@kitman/core/deploy'
import { guard } from '@kitman/core/schema'
import type { ProjectDetail } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  deliveryCeilings,
  endOfLocalDay,
  localDay,
  setMissionDeliveryGrantAtom,
  type ActiveDeliveryGrant,
  type DeliveryCeiling
} from '~/utils/missions'
import { deployTargetsAtom, releaseCommandAtom } from '~/utils/settings-atoms'

const props = defineProps<{
  workspaceId: string
  projectId: string
  grant?: ActiveDeliveryGrant | undefined
  repositories: readonly Pick<ProjectDetail['repositories'][number], 'repoBindingId' | 'repository'>[]
}>()

const emit = defineEmits<{ saved: []; cancel: [] }>()

const save = useAtomAction(setMissionDeliveryGrantAtom)

// The live grant can lapse or be replaced while the form is open; a save sends what the form shows.
const initialEnd = props.grant?.expiresAt

const initialEndDay = initialEnd === undefined ? '' : localDay(initialEnd)

const ceiling = ref<DeliveryCeiling>(props.grant?.ceiling ?? 'merge')

const chosen = ref<readonly string[]>(props.grant?.deployTargets ?? [])

const entered = ref<readonly string[]>(props.grant?.deployTargets ?? [])

const endDay = ref(initialEndDay)

const targetReadsAtom = computed(() => {
  const { workspaceId, repositories } = props

  return Atom.make(get =>
    repositories.map(({ repoBindingId, repository }) => ({
      repository,
      read: get(deployTargetsAtom(workspaceId)(repoBindingId))
    }))
  )
})

const targetReads = useAtomValue(() => targetReadsAtom.value)

const targetViews = computed(() => targetReads.value.map(({ repository, read }) => ({ repository, view: readView(read) })))

const readingTargets = computed(() => targetReads.value.some(({ read }) => AsyncResult.isInitial(read)))

const unreadRepositories = computed(() =>
  targetViews.value.flatMap(({ repository, view }) => (view.state === 'failed' ? [repository] : []))
)

const targets = computed(() => [
  ...new Set([
    ...targetViews.value.flatMap(({ view }) => readValue(view)?.targets.map(({ target }) => target) ?? []),
    ...entered.value
  ])
])

const allowsRelease = computed(() => ceiling.value === 'tag' || ceiling.value === 'deploy')

const releaseCommandReadsAtom = computed(() => {
  const { workspaceId, repositories } = props

  return allowsRelease.value
    ? Atom.make(get =>
        repositories.map(({ repoBindingId, repository }) => ({
          repository,
          read: get(releaseCommandAtom(workspaceId)(repoBindingId))
        }))
      )
    : Atom.make(() => [])
})

const releaseCommandReads = useAtomValue(() => releaseCommandReadsAtom.value)

const releaseCommandViews = computed(() =>
  releaseCommandReads.value.map(({ repository, read }) => ({ repository, view: readView(read) }))
)

const configuredReleaseCommands = computed(() =>
  releaseCommandViews.value.flatMap(({ repository, view }) => {
    const command = readValue(view)?.releaseCommand

    return command?.status === 'configured'
      ? [{ repository, command: command.command, directory: command.directory, configFile: command.configFile }]
      : []
  })
)

const unreadReleaseCommands = computed(() =>
  releaseCommandViews.value.flatMap(({ repository, view }) => {
    if (view.state === 'failed') return [{ repository, reason: view.message }]

    const command = readValue(view)?.releaseCommand

    return command?.status === 'unread' ? [{ repository, reason: command.reason }] : []
  })
)

const releaseCommandDisclosure = computed(() => {
  const entries = configuredReleaseCommands.value.map(({ repository, command, directory, configFile }) => {
    const where = directory === undefined ? `from ${configFile}` : `in ${directory}, from ${configFile}`

    return `${repository} runs \`${command}\` (${where})`
  })

  return `${entries.join('; ')}. Activating this ${ceiling.value} grant allows running commands.release without asking.`
})

const unreadReleaseCommandText = computed(() =>
  unreadReleaseCommands.value.map(({ repository, reason }) => `${repository} (${reason})`).join('; ')
)

const choose = (target: string, on: boolean) => {
  const others = chosen.value.filter(name => name !== target)

  chosen.value = on ? [...others, target] : others
}

const draft = ref('')

const draftName = computed(() => draft.value.trim())

const isTargetName = guard(DeployTargetName)

const draftError = computed(() =>
  draftName.value === '' || isTargetName(draftName.value)
    ? undefined
    : 'Use letters, digits, dots, dashes, underscores and slashes, up to 100.'
)

const enter = () => {
  if (draftName.value === '' || draftError.value !== undefined) return

  entered.value = [...entered.value, draftName.value]
  choose(draftName.value, true)
  draft.value = ''
}

const tried = ref(false)

const targetsError = computed(() =>
  ceiling.value === 'deploy' && chosen.value.length === 0
    ? 'Choose or enter at least one Deploy Target.'
    : undefined
)

const checkedAt = ref(new Date())

const endDayError = computed(() =>
  endDay.value !== '' && endDay.value < localDay(checkedAt.value)
    ? 'Choose today or a later date.'
    : undefined
)

const expiresAt = () => {
  if (endDay.value === '') return undefined

  // An unchanged date keeps the exact time an agent or the API may have set, unless it has passed.
  const keepsInitialEnd =
    initialEnd !== undefined && endDay.value === initialEndDay && new Date(initialEnd) > checkedAt.value

  return keepsInitialEnd ? initialEnd : endOfLocalDay(endDay.value)
}

const cancel = () => {
  if (!save.pending.value) emit('cancel')
}

const submit = async () => {
  if (save.pending.value) return

  if (ceiling.value === 'deploy') enter()

  tried.value = true
  checkedAt.value = new Date()

  if (targetsError.value !== undefined || endDayError.value !== undefined) return

  if (ceiling.value === 'deploy' && draftError.value !== undefined) return

  const ends = expiresAt()

  const saved = await save.run({
    workspaceId: props.workspaceId,
    projectId: props.projectId,
    grant: {
      ceiling: ceiling.value,
      ...(ceiling.value === 'deploy' ? { deployTargets: [...chosen.value] } : undefined),
      ...(ends === undefined ? undefined : { expiresAt: ends })
    }
  })

  if (saved) emit('saved')
}

const form = useTemplateRef<HTMLFormElement>('form')

onMounted(() => form.value?.querySelector<HTMLElement>('[role="radio"][data-state="checked"]')?.focus())
</script>

<template>
  <form
    ref="form"
    class="space-y-4 rounded-lg bg-(--kitman-card) p-4"
    novalidate
    :aria-label="grant ? 'Change the delivery grant' : 'Give a delivery grant'"
    @submit.prevent="submit"
    @keydown.esc="cancel"
  >
    <URadioGroup
      v-model="ceiling"
      :legend="`Without asking, this ${missionCopy.noun}'s PM may`"
      :items="[...deliveryCeilings]"
      :disabled="save.pending.value"
    />
    <fieldset v-if="ceiling === 'deploy'" class="space-y-2" :disabled="save.pending.value">
      <legend class="text-sm font-medium">Deploy Targets</legend>
      <p class="text-sm text-muted">Targets you leave out are never deployed automatically.</p>
      <p v-if="readingTargets" class="text-sm text-muted" role="status">Reading Deploy Targets…</p>
      <p v-if="unreadRepositories.length > 0" class="text-sm text-warning" role="status">
        The Deploy Targets of {{ unreadRepositories.join(', ') }} could not be read. Enter their names instead.
      </p>
      <UCheckbox
        v-for="target in targets"
        :key="target"
        :model-value="chosen.includes(target)"
        :label="target"
        :ui="{ label: '[overflow-wrap:anywhere]' }"
        @update:model-value="on => choose(target, on === true)"
      />
      <UFormField label="Another Deploy Target" name="delivery-grant-target" :error="draftError">
        <div class="flex gap-2">
          <UInput
            v-model="draft"
            class="min-w-0 flex-1 sm:max-w-64"
            maxlength="100"
            autocapitalize="none"
            placeholder="production"
            @keydown.enter.prevent="enter"
          />
          <UButton
            color="neutral"
            variant="outline"
            label="Add"
            aria-label="Add the Deploy Target"
            :disabled="draftName === '' || draftError !== undefined"
            :title="draftName === '' ? 'Name the Deploy Target first' : draftError"
            @click="enter"
          />
        </div>
      </UFormField>
      <p v-if="tried && targetsError" class="text-sm text-error" role="alert">{{ targetsError }}</p>
    </fieldset>
    <UFormField label="End date (optional)" name="delivery-grant-end" help="It lasts through this day." :error="endDayError">
      <UInput v-model="endDay" type="date" :min="localDay(new Date())" :disabled="save.pending.value" />
    </UFormField>
    <UAlert
      v-if="allowsRelease && configuredReleaseCommands.length > 0"
      color="warning"
      variant="soft"
      icon="i-lucide-terminal"
      title="This grant allows running commands.release"
      :description="releaseCommandDisclosure"
      data-release-command-disclosure
    />
    <UAlert
      v-if="allowsRelease && unreadReleaseCommands.length > 0"
      color="warning"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Could not check commands.release"
      :description="`Kitman could not read commands.release for ${unreadReleaseCommandText}.`"
      data-release-command-unread
    />
    <UAlert
      color="warning"
      variant="soft"
      icon="i-lucide-triangle-alert"
      description="This grant bounds Kitman's own merge, tag, and deploy steps. If your repository's CI deploys automatically on a merge or tag push, protect production on your forge (for example with a manual job or protected environment)."
      data-ci-deploy-warning
    />
    <UAlert
      v-if="save.failure.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The grant was not saved"
      :description="save.failure.value"
      role="alert"
    />
    <div class="flex flex-wrap gap-2">
      <UButton type="submit" size="sm" variant="soft" :label="grant ? 'Save changes' : 'Give grant'" :loading="save.pending.value" />
      <UButton
        size="sm"
        color="neutral"
        variant="ghost"
        label="Cancel"
        :disabled="save.pending.value"
        :title="save.pending.value ? 'Wait until the grant is saved' : undefined"
        @click="cancel"
      />
    </div>
  </form>
</template>
