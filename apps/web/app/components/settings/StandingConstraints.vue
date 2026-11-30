<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { readValue, readView } from '~/utils/kitman-atoms'
import { standingConstraintChangeAtom, standingConstraintsAtom } from '~/utils/settings-atoms'

const props = defineProps<{ readonly workspaceId: string; readonly repoBindings: readonly RepoBinding[] }>()

const repoBindingId = ref('')

watch(
  () => props.repoBindings,
  bindings => {
    if (!bindings.some(binding => binding.id === repoBindingId.value)) repoBindingId.value = bindings[0]?.id ?? ''
  },
  { immediate: true }
)

const constraints = useAtomValue(() => standingConstraintsAtom(props.workspaceId)(repoBindingId.value))

const standing = computed(() => readValue(readView(constraints.value)))

const draft = ref('')

const addBlocked = computed(() => (draft.value.trim() ? undefined : 'Write the constraint first'))

const { run, failure } = useAtomAction(standingConstraintChangeAtom)

const { busy, send, sending, waitReason } = useSender()

async function add() {
  if (
    await send('add', () =>
      run({ kind: 'add', workspaceId: props.workspaceId, repoBindingId: repoBindingId.value, text: draft.value.trim() })
    )
  )
    draft.value = ''
}

function remove(id: string) {
  return send(`remove:${id}`, () =>
    run({ kind: 'remove', workspaceId: props.workspaceId, repoBindingId: repoBindingId.value, constraintId: id })
  )
}
</script>

<template>
  <section id="constraints" class="kitman-settings-section" aria-labelledby="constraints-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="constraints-heading">Standing constraints</h2>
        <p class="text-sm text-muted">
          Every Run on this repository starts with these in its Intent. Runs already started keep what they have.
        </p>
      </div>
    </div>
    <p v-if="repoBindings.length === 0" class="text-sm text-muted">Bind a repository to give it standing constraints.</p>
    <template v-else>
      <UFormField v-if="repoBindings.length > 1" label="Repository" class="mb-4">
        <USelect
          v-model="repoBindingId"
          :items="repoBindings.map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))"
        />
      </UFormField>
      <ul class="kitman-settings-list" aria-label="Standing constraints">
        <li v-for="constraint in standing?.items ?? []" :key="constraint.id">
          <span class="font-mono">{{ constraint.text }}</span>
          <CommonConfirmAction
            label="Remove"
            :aria-label="`Remove ${constraint.text}`"
            confirm-label="Remove it from the Intent of every new Run"
            :loading="sending(`remove:${constraint.id}`)"
            :disabled="busy"
            :disabled-reason="waitReason(`remove:${constraint.id}`)"
            @confirm="remove(constraint.id)"
          />
        </li>
        <li v-if="standing?.items.length === 0" class="text-sm text-muted">None yet.</li>
      </ul>
      <form class="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end" @submit.prevent="add">
        <UFormField label="Constraint" help="rule:protected_paths:<glob>[,<glob>…] keeps changes out of those paths; any other text is judged as written.">
          <UInput v-model="draft" placeholder="e.g. rule:protected_paths:db/migrations/released/**" class="w-full" :maxlength="1000" />
        </UFormField>
        <UButton type="submit" label="Add" variant="soft" :loading="sending('add')" :disabled="addBlocked !== undefined || busy" :title="addBlocked ?? waitReason('add')" />
      </form>
      <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
    </template>
  </section>
</template>
