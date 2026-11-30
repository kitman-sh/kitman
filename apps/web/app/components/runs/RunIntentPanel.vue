<script setup lang="ts">
import type { RunIntent, RunIntentAmend, RunIntentConstraint } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { constraintSpelling } from '~/utils/run-intent'

const props = defineProps<{ readonly runId: string; readonly amendable: boolean }>()

const config = useRuntimeConfig()

const intentUrl = () => `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(props.runId)}/intent`

const intentQuery = useQuery<RunIntent>({
  queryKey: computed(() => ['kitman', 'run', props.runId, 'intent']),
  enabled: useHydratedQueryEnabled(() => props.runId.length > 0),
  queryFn: ({ signal }) => browserFetchJson<RunIntent>('runIntent', intentUrl(), { credentials: 'include', signal })
})

const current = computed(() => intentQuery.data.value?.current)

const constraint = ref('')

const addBlocked = computed(() => (constraint.value.trim() ? undefined : 'Write the constraint first'))

const editing = ref<{ readonly kind: 'goal'; text: string } | { readonly kind: 'constraint'; readonly id: string; text: string }>()

const editGoal = () => {
  if (current.value !== undefined) editing.value = { kind: 'goal', text: current.value.goal }
}

const editConstraint = (item: RunIntentConstraint) => {
  editing.value = { kind: 'constraint', id: item.id, text: constraintSpelling(item) }
}

async function saveEdit() {
  const edit = editing.value

  if (edit === undefined || !edit.text.trim()) return

  const saved = await amend(
    edit.kind === 'goal'
      ? { kind: 'set_goal', goal: edit.text }
      : { kind: 'edit_constraint', id: edit.id, constraint: edit.text }
  )

  if (saved) editing.value = undefined
}

const { busy, send, sending, waitReason } = useSender()

const error = ref('')

const amendmentKey = (amendment: RunIntentAmend) =>
  amendment.kind === 'remove_constraint' ? `remove:${amendment.id}` : amendment.kind

const amend = (amendment: RunIntentAmend) => send(amendmentKey(amendment), () => sendAmendment(amendment))

async function sendAmendment(amendment: RunIntentAmend) {
  error.value = ''

  try {
    await browserFetchJson<RunIntent>('amendRunIntent', intentUrl(), {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(amendment)
    })

    if (amendment.kind === 'add_constraint') constraint.value = ''
    await intentQuery.refetch()

    return true
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'The Intent was not amended.'

    return false
  }
}
</script>

<template>
  <section class="kitman-record-section mt-6" aria-labelledby="run-intent-heading">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 id="run-intent-heading" class="text-base font-semibold text-highlighted">Intent</h2>
      <UBadge v-if="current" color="neutral" variant="subtle" :label="`v${current.version} · corrections ${current.corrections ? 'on' : 'off'}`" />
    </div>
    <p v-if="!current" class="mt-3 text-sm text-muted">This Run started before Runs had an Intent.</p>
    <template v-else>
      <form v-if="editing?.kind === 'goal'" class="mt-3 space-y-2" @submit.prevent="saveEdit">
        <UFormField label="Goal" description="Saving makes a new Intent version.">
          <UTextarea v-model="editing.text" class="w-full" :rows="3" :maxlength="4000" autoresize autofocus />
        </UFormField>
        <div class="flex gap-2">
          <UButton type="submit" label="Save" size="sm" variant="soft" :loading="sending('set_goal')" :disabled="busy || !editing.text.trim() || editing.text.trim() === current.goal" :title="!editing.text.trim() ? 'Write the goal first' : editing.text.trim() === current.goal ? 'Change the goal first' : waitReason('set_goal', 'Wait for the other change to the Intent')" />
          <UButton label="Cancel" size="sm" color="neutral" variant="ghost" @click="editing = undefined" />
        </div>
      </form>
      <div v-else class="mt-3 flex items-start gap-2">
        <MarkdownText :text="current.goal" class="flex-1 text-sm text-highlighted" />
        <UButton v-if="amendable" size="xs" color="neutral" variant="ghost" icon="i-lucide-pencil" aria-label="Edit the goal" @click="editGoal" />
      </div>
      <div v-if="current.doneWhen.length" class="mt-4 text-sm">
        <h3 class="text-muted">Done when</h3>
        <ul class="mt-1 list-disc pl-5 text-highlighted"><li v-for="condition in current.doneWhen" :key="condition">{{ condition }}</li></ul>
      </div>
      <div class="mt-4 text-sm">
        <h3 class="text-muted">Constraints</h3>
        <p v-if="current.constraints.length === 0" class="mt-1 text-muted">None.</p>
        <ul v-else class="mt-1 space-y-1">
          <li v-for="item in current.constraints" :key="item.id" class="flex flex-wrap items-center gap-2">
            <UBadge :color="item.severity === 'block' ? 'error' : 'warning'" variant="subtle" size="sm" :label="item.severity" />
            <UBadge color="neutral" variant="outline" size="sm" :label="item.source" />
            <form v-if="editing?.kind === 'constraint' && editing.id === item.id" class="flex min-w-64 flex-1 flex-wrap items-center gap-2" @submit.prevent="saveEdit">
              <UInput v-model="editing.text" class="min-w-64 flex-1" :aria-label="`Reword ${item.id}`" :maxlength="1000" autofocus />
              <UButton type="submit" label="Save" size="xs" variant="soft" :loading="sending('edit_constraint')" :disabled="busy || !editing.text.trim()" :title="!editing.text.trim() ? 'Write the constraint first' : waitReason('edit_constraint', 'Wait for the other change to the Intent')" />
              <UButton label="Cancel" size="xs" color="neutral" variant="ghost" @click="editing = undefined" />
            </form>
            <template v-else>
              <span class="text-highlighted">{{ item.text }}</span>
              <code class="text-xs text-muted">{{ item.id }}</code>
              <UButton v-if="amendable" size="xs" color="neutral" variant="ghost" icon="i-lucide-pencil" :aria-label="`Edit ${item.id}`" @click="editConstraint(item)" />
              <UButton v-if="amendable" size="xs" color="neutral" variant="ghost" icon="i-lucide-x" :aria-label="`Remove ${item.id}`" :loading="sending(`remove:${item.id}`)" :disabled="busy" :title="waitReason(`remove:${item.id}`, 'Wait for the other change to the Intent')" @click="amend({ kind: 'remove_constraint', id: item.id })" />
            </template>
          </li>
        </ul>
      </div>
      <div v-if="amendable" class="mt-5 space-y-3">
        <form class="flex flex-wrap items-end gap-2" @submit.prevent="amend({ kind: 'add_constraint', constraint })">
          <UFormField label="Add a constraint" description="rule:protected_paths:<glob>[,<glob>…] spells a rule." class="min-w-64 flex-1">
            <UInput v-model="constraint" class="w-full" placeholder="e.g. Keep the public API unchanged" :maxlength="1000" />
          </UFormField>
          <UButton type="submit" label="Add" variant="soft" :loading="sending('add_constraint')" :disabled="addBlocked !== undefined || busy" :title="addBlocked ?? waitReason('add_constraint', 'Wait for the other change to the Intent')" />
        </form>
        <UButton :label="current.corrections ? 'Switch corrections off' : 'Switch corrections on'" color="neutral" variant="outline" size="sm" :loading="sending('set_corrections')" :disabled="busy" :title="waitReason('set_corrections', 'Wait for the other change to the Intent')" @click="amend({ kind: 'set_corrections', on: !current.corrections })" />
      </div>
      <UAlert v-if="error" class="mt-4" color="error" variant="soft" title="Not amended" :description="error" role="alert" />
      <details class="mt-4 text-sm">
        <summary class="cursor-pointer text-muted">Versions</summary>
        <ol class="mt-2 space-y-1">
          <li v-for="version in intentQuery.data.value?.versions ?? []" :key="version.version" class="text-muted">
            v{{ version.version }} · {{ version.change }} by {{ version.author.actorId }} · <CommonTimestamp :at="version.createdAt" />
          </li>
        </ol>
      </details>
    </template>
  </section>
</template>
