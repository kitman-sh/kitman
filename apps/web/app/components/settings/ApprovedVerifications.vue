<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { readValue, readView } from '~/utils/kitman-atoms'
import { approvedVerificationsAtom, verificationChangeAtom } from '~/utils/settings-atoms'

const props = defineProps<{ readonly workspaceId: string; readonly repoBindings: readonly RepoBinding[] }>()

const repoBindingId = ref('')

watch(
  () => props.repoBindings,
  bindings => {
    if (!bindings.some(binding => binding.id === repoBindingId.value)) repoBindingId.value = bindings[0]?.id ?? ''
  },
  { immediate: true }
)

const verifications = useAtomValue(() => approvedVerificationsAtom(props.workspaceId)(repoBindingId.value))

const approved = computed(() => readValue(readView(verifications.value)))

const emptyDraft = { name: '', command: '', workingDirectory: '', pipeline: false, readsTarget: false, asCommand: false }

const draft = reactive({ ...emptyDraft })

const approveBlocked = computed(() =>
  !draft.name.trim() ? 'Name the check first' : !draft.command.trim() ? 'Give the command it runs first' : undefined
)

// Re-approving a check starts from its own flags, so they are not turned off unnoticed.
watch(
  () => draft.name.trim(),
  name => {
    const existing = approved.value?.items.find(check => check.name === name)

    if (existing === undefined) return
    draft.pipeline = existing.pipeline === true
    draft.readsTarget = existing.readsTarget === true
    draft.asCommand = existing.kind === 'command'
  }
)

const checks = computed(() => (approved.value?.items ?? []).filter(check => check.kind !== 'command'))

const pipelineOnly = computed(() => checks.value.every(check => check.pipeline === true))

const { run, failure } = useAtomAction(verificationChangeAtom)

const { busy, send, sending, waitReason } = useSender()

async function approve() {
  const approvedCheck = await send('approve', () => run({
    kind: 'approve',
    workspaceId: props.workspaceId,
    repoBindingId: repoBindingId.value,
    check: {
      name: draft.name.trim(),
      command: draft.command.trim(),
      ...(draft.workingDirectory.trim() ? { workingDirectory: draft.workingDirectory.trim() } : undefined),
      ...(draft.asCommand
        ? { kind: 'command' as const }
        : { pipeline: draft.pipeline, readsTarget: draft.readsTarget })
    }
  }))

  if (approvedCheck) Object.assign(draft, emptyDraft)
}

function remove(name: string) {
  return send(`remove:${name}`, () =>
    run({ kind: 'remove', workspaceId: props.workspaceId, repoBindingId: repoBindingId.value, name })
  )
}
</script>

<template>
  <section id="verifications" class="kitman-settings-section" aria-labelledby="verifications-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="verifications-heading">Approved verifications</h2>
        <p class="text-sm text-muted">
          The checks a Runner runs as evidence for this repository, and the commands a Loop's command Step runs by
          name. Kitman holds them; nothing in a branch changes them, and no Run or agent approves one.
        </p>
      </div>
    </div>
    <p v-if="repoBindings.length === 0" class="text-sm text-muted">Bind a repository to approve its verifications.</p>
    <template v-else>
      <UFormField v-if="repoBindings.length > 1" label="Repository" class="mb-4">
        <USelect
          v-model="repoBindingId"
          :items="repoBindings.map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))"
        />
      </UFormField>
      <ul class="kitman-settings-list" aria-label="Approved verifications">
        <li v-for="check in approved?.items ?? []" :key="check.id">
          <div>
            <strong>{{ check.name }}</strong>
            <span class="font-mono">{{ check.command }}{{ check.workingDirectory ? ` (in ${check.workingDirectory})` : '' }}</span>
            <UBadge v-if="check.pipeline" color="neutral" variant="soft" label="Pipeline" />
            <UBadge v-if="check.readsTarget" color="neutral" variant="soft" label="Reads the target" />
            <UBadge v-if="check.kind === 'command'" color="neutral" variant="soft" label="Command" />
          </div>
          <CommonConfirmAction
            label="Remove"
            :aria-label="`Remove ${check.name}`"
            :confirm-label="
              check.kind === 'command'
                ? `Remove ${check.name}, so no command Step runs it`
                : `Remove ${check.name}, so no Runner runs it as evidence`
            "
            :warning="
              check.kind !== 'command' && checks.length === 1
                ? 'It is the last check; a verify Step will have nothing to run.'
                : undefined
            "
            :loading="sending(`remove:${check.name}`)"
            :disabled="busy"
            :disabled-reason="waitReason(`remove:${check.name}`)"
            @confirm="remove(check.name)"
          />
        </li>
        <li v-if="checks.length === 0" class="text-sm text-muted">
          None approved yet; a verify Step has nothing to run.
        </li>
        <li v-else-if="pipelineOnly" class="text-sm text-muted">
          Only pipeline checks are approved; a verify Step that names no checks leaves them out.
        </li>
      </ul>
      <form class="mt-4 grid gap-3 sm:grid-cols-[10rem_1fr_10rem_auto] sm:items-end" @submit.prevent="approve">
        <UFormField label="Name"><UInput v-model="draft.name" placeholder="e.g. test" class="w-full" /></UFormField>
        <UFormField label="Command"><UInput v-model="draft.command" placeholder="e.g. bun run test" class="w-full" /></UFormField>
        <UFormField label="Directory"><UInput v-model="draft.workingDirectory" placeholder="optional" class="w-full" /></UFormField>
        <UButton type="submit" label="Approve" variant="soft" :loading="sending('approve')" :disabled="approveBlocked !== undefined || busy" :title="approveBlocked ?? waitReason('approve')" />
        <UCheckbox
          v-model="draft.asCommand"
          class="sm:col-span-4"
          label="A command"
          description="A Loop's command Step runs it by name, with its own arguments, where the Run's agent Steps run; verify never runs it."
        />
        <UCheckbox
          v-if="!draft.asCommand"
          v-model="draft.pipeline"
          class="sm:col-span-4"
          label="The repository's pipeline"
          description="Its forge runs no pipeline, so Shepherd runs this on a ChangeRequest's head and reports it. A verify Step that names no checks leaves it out."
        />
        <UCheckbox
          v-if="!draft.asCommand"
          v-model="draft.readsTarget"
          class="sm:col-span-4"
          label="Reads the target branch"
          description="Like a migration history test, it holds only for the target it read, so it runs at every verify, and Shepherd runs it again each time the target moves while a ChangeRequest waits for a person to merge it."
        />
      </form>
      <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
    </template>
  </section>
</template>
