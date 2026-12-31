<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import { describeEmbedderRoute, EmbedderQueryDisclosure } from '@kitman/core/browser'
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  setTeamEmbedderAtom,
  teamEmbedderAtom,
  workspaceEmbedderAtom,
  type StampedTeamEmbedder
} from '~/utils/workspace-embedder'

const props = defineProps<{ workspaceId: string; team: TeamDetail }>()

const embedder = useAtomValue(() => teamEmbedderAtom(props.workspaceId, props.team.id))

const view = computed(() => readView(embedder.value))

const committed = shallowRef<StampedTeamEmbedder & { readonly teamId: string }>()

const current = computed(() => {
  const read = readValue(view.value)
  const saved = committed.value

  if (saved?.teamId !== props.team.id) return read?.state

  return read !== undefined && read.at > saved.at ? read.state : saved.state
})

const saving = ref(false)

const saveError = ref('')

const registry = injectRegistry()

const set = useAtomSet(() => setTeamEmbedderAtom, { mode: 'promiseExit' })

const reload = () => registry.refresh(teamEmbedderAtom(props.workspaceId, props.team.id))

// Refresh when the Team switches visibility so Private opt-out state stays current.
watch(
  () => props.team.visibility,
  () => {
    reload()
  }
)

const toggleEmbedding = async (enabled: boolean) => {
  if (saving.value || props.team.visibility !== 'private') return

  const workspaceId = props.workspaceId
  const teamId = props.team.id
  saving.value = true
  saveError.value = ''

  try {
    const exit = await set({ workspaceId, teamId, setting: { optedOut: !enabled } })

    if (Exit.isFailure(exit)) {
      if (props.team.id === teamId) saveError.value = failureMessage(exit.cause)

      return
    }

    committed.value = { teamId, ...exit.value }
    registry.refresh(teamEmbedderAtom(workspaceId, teamId))
    registry.refresh(workspaceEmbedderAtom(workspaceId))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="space-y-3 border-t border-default pt-6" aria-labelledby="team-embedder-heading">
    <div>
      <h2 id="team-embedder-heading" class="text-base font-medium text-highlighted">Finding related work</h2>
      <p class="text-sm text-muted">
        Where this Team's text goes when the Workspace selects an Embedder space.
      </p>
    </div>

    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">
      Reading this Team's embedder disclosure…
    </p>
    <UAlert
      v-else-if="view.state === 'failed' || view.state === 'stale'"
      :color="view.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="
        view.state === 'failed'
          ? 'The embedder disclosure could not be read'
          : 'The embedder disclosure could not be read again'
      "
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />

    <template v-if="current !== undefined">
      <div class="rounded-md border border-default p-4 text-sm space-y-2">
        <dl class="space-y-1 text-muted">
          <div>
            <dt class="inline font-medium text-highlighted">Selected Embedder: </dt>
            <dd class="inline">
              <span v-if="current.selected === null">None — search stays lexical only.</span>
              <span v-else>
                {{ current.selected.model }} · {{ current.selected.revision }} · {{ current.selected.dimensions }} dimensions
              </span>
            </dd>
          </div>
          <div>
            <dt class="inline font-medium text-highlighted">Source kinds: </dt>
            <dd class="inline">
              {{ current.disclosure.sourceKinds.length === 0 ? 'none' : current.disclosure.sourceKinds.join(', ') }}
            </dd>
          </div>
          <div>
            <dt class="inline font-medium text-highlighted">Search queries: </dt>
            <dd class="inline">
              {{
                current.optedOut
                  ? 'Not sent (this Team is opted out).'
                  : current.disclosure.searchQueriesSent
                    ? EmbedderQueryDisclosure
                    : 'Not sent while no Embedder space is selected.'
              }}
            </dd>
          </div>
        </dl>

        <div v-if="current.selected !== null" class="space-y-1">
          <p class="font-medium text-highlighted">Eligible Runner routes</p>
          <p v-if="current.disclosure.runners.length === 0" class="text-muted">
            No Runners that may serve this Team currently report the selected space.
          </p>
          <ul v-else class="list-disc pl-5 text-muted space-y-0.5">
            <li v-for="runner in current.disclosure.runners" :key="runner.runnerId">
              {{ runner.runnerName }} ({{ runner.online ? 'online' : 'offline' }})
              <template v-if="runner.routes.length > 0">
                · {{ runner.routes.map(describeEmbedderRoute).join(', ') }}
              </template>
            </li>
          </ul>
        </div>

        <p class="text-xs text-muted">{{ current.disclosure.optOutNote }}</p>
      </div>

      <UFormField
        v-if="team.visibility === 'private' && current.canChangeOptOut"
        name="team-embedder-enabled"
        :help="
          current.optedOut
            ? 'Opted out — this Team uses lexical search only. Switching back on enqueues this Team’s sources.'
            : 'Switching off stops new sends, deletes stored vectors and statuses, and cancels queued and leased embedding units.'
        "
      >
        <USwitch
          :model-value="!current.optedOut"
          :disabled="saving"
          label="Embed this Private Team's text"
          @update:model-value="toggleEmbedding(Boolean($event))"
        />
      </UFormField>

      <UAlert
        v-if="saveError"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="Could not update the Team's embedder setting"
        :description="saveError"
        role="alert"
      />
    </template>
  </section>
</template>
