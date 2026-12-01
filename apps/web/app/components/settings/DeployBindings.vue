<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { readValue, readView } from '~/utils/kitman-atoms'
import { deployBindingChangeAtom, deployBindingsAtom } from '~/utils/settings-atoms'

const props = defineProps<{
  readonly workspaceId: string
  readonly teamId?: string
  /** The selected Team's repositories, which a branch is bound from; undefined until they are read. */
  readonly repoBindings: readonly RepoBinding[] | undefined
  readonly repoBindingsFailed?: boolean
  readonly canChange: boolean
}>()

const deployBindings = useAtomValue(() => deployBindingsAtom(props.workspaceId))

const bindings = computed(() => readValue(readView(deployBindings.value)))

const actorName = useActorName(() => props.workspaceId)

const draft = reactive({ repoBindingId: '', branch: 'main', kitName: '', layer: 'workspace' })

const bindBlocked = computed(() =>
  !draft.repoBindingId
    ? 'Choose a repository first'
    : !draft.branch.trim()
      ? 'Name the branch first'
      : !draft.kitName.trim()
        ? 'Name the Kit first'
        : undefined
)

const repositories = computed(() =>
  (props.repoBindings ?? []).map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))
)

const layers = computed(() => [
  { label: 'Workspace', value: 'workspace' },
  ...(props.teamId ? [{ label: 'This Team', value: 'team' }] : [])
])

const { run, failure } = useAtomAction(deployBindingChangeAtom)

const { busy, send, sending, waitReason } = useSender()

async function bind() {
  const created = await send('bind', () => run({
    kind: 'create',
    workspaceId: props.workspaceId,
    binding: {
      repoBindingId: draft.repoBindingId,
      branch: draft.branch.trim(),
      kitName: draft.kitName.trim(),
      ...(draft.layer === 'team' && props.teamId ? { teamId: props.teamId } : undefined)
    }
  }))

  if (created) Object.assign(draft, { kitName: '' })
}

function remove(id: string) {
  return send(`unbind:${id}`, () => run({ kind: 'delete', workspaceId: props.workspaceId, bindingId: id }))
}
</script>

<template>
  <div class="mt-4">
    <ul class="kitman-settings-list" aria-label="Deploy Bindings">
      <li v-for="binding in bindings?.items ?? []" :key="binding.id">
        <div>
          <strong class="font-mono">{{ binding.kitName }}</strong>
          <span>
            {{ binding.repository }} · branch {{ binding.branch }} ·
            {{ binding.layer === 'workspace' ? 'Workspace' : `Team ${binding.teamId}` }} · acts for
            {{ actorName(binding.createdByUserId) }} · <CommonTimestamp :at="binding.createdAt" />
          </span>
        </div>
        <CommonConfirmAction
          v-if="canChange"
          label="Unbind"
          :confirm-label="`Unbind, so ${binding.kitName} no longer deploys from ${binding.repository} branch ${binding.branch}`"
          :loading="sending(`unbind:${binding.id}`)"
          :disabled="busy"
          :disabled-reason="waitReason(`unbind:${binding.id}`)"
          @confirm="remove(binding.id)"
        />
      </li>
      <li v-if="bindings?.items.length === 0" class="text-sm text-muted">
        No Deploy Bindings yet.
      </li>
    </ul>
    <p v-if="canChange && repoBindings === undefined && repoBindingsFailed" class="mt-4 text-sm text-error" role="alert">
      The repositories could not be read, so no branch can be bound yet.
    </p>
    <USkeleton v-else-if="canChange && repoBindings === undefined" class="mt-4 h-10" aria-label="Loading the repositories" />
    <p v-else-if="canChange && repoBindings?.length === 0" class="mt-4 text-sm text-muted">
      Bind a repository to deploy Kits from its branches.
    </p>
    <form
      v-else-if="canChange"
      class="mt-4 grid gap-3 sm:grid-cols-[1fr_8rem_1fr_9rem_auto] sm:items-end"
      @submit.prevent="bind"
    >
      <UFormField label="Repository">
        <USelect v-model="draft.repoBindingId" :items="repositories" placeholder="Choose" class="w-full" />
      </UFormField>
      <UFormField label="Branch"><UInput v-model="draft.branch" class="w-full" /></UFormField>
      <UFormField label="Kit"><UInput v-model="draft.kitName" placeholder="e.g. @acme/loops" class="w-full" /></UFormField>
      <UFormField label="Layer"><USelect v-model="draft.layer" :items="layers" class="w-full" /></UFormField>
      <UButton
        type="submit"
        label="Bind"
        :loading="sending('bind')"
        :disabled="bindBlocked !== undefined || busy"
        :title="bindBlocked ?? waitReason('bind')"
      />
    </form>
    <p v-else class="text-sm text-muted">Only Workspace owners and admins bind branches to deploy.</p>
    <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
  </div>
</template>
