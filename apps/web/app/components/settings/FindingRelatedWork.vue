<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import { describeEmbedderRoute, EmbedderQueryDisclosure } from '@kitman/core/browser'
import type { RunnerEmbedderRoute, WorkspaceEmbedderSpace } from '@kitman/core'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  setWorkspaceEmbedderAtom,
  workspaceEmbedderAtom,
  type StampedWorkspaceEmbedder
} from '~/utils/workspace-embedder'

const NoneChoice = 'none'

const props = defineProps<{ workspaceId: string; canChange: boolean }>()

const embedder = useAtomValue(() => workspaceEmbedderAtom(props.workspaceId))

const view = computed(() => readView(embedder.value))

/** The last save's committed state, shown until a read that started after it lands. */
const committed = shallowRef<StampedWorkspaceEmbedder & { readonly workspaceId: string }>()

const current = computed(() => {
  const read = readValue(view.value)
  const saved = committed.value

  if (saved?.workspaceId !== props.workspaceId) return read?.state

  return read !== undefined && read.at > saved.at ? read.state : saved.state
})

const selectedKey = computed(() => current.value?.selected?.spaceKey ?? NoneChoice)

const draft = ref(NoneChoice)

watch(
  selectedKey,
  value => {
    draft.value = value
  },
  { immediate: true }
)

const dirty = computed(() => draft.value !== selectedKey.value)

const saving = ref(false)

const saveError = ref('')

const savedMessage = ref('')

const registry = injectRegistry()

const reload = () => registry.refresh(workspaceEmbedderAtom(props.workspaceId))

const set = useAtomSet(() => setWorkspaceEmbedderAtom, { mode: 'promiseExit' })

const routeLabel = (route: RunnerEmbedderRoute) => describeEmbedderRoute(route)

const runnerSummary = (space: WorkspaceEmbedderSpace) => {
  if (space.onlineRunnerCount === 0) return 'no Runner online'

  return `${space.onlineRunnerCount} of ${space.runnerCount} Runner${space.runnerCount === 1 ? '' : 's'} online`
}

const submit = async () => {
  if (!props.canChange || saving.value || !dirty.value) return

  const workspaceId = props.workspaceId
  const spaceKey = draft.value === NoneChoice ? null : draft.value
  saving.value = true
  saveError.value = ''
  savedMessage.value = ''

  try {
    const exit = await set({ workspaceId, setting: { spaceKey } })

    if (Exit.isFailure(exit)) {
      if (props.workspaceId === workspaceId) saveError.value = failureMessage(exit.cause)

      return
    }

    committed.value = { workspaceId, ...exit.value }

    if (props.workspaceId === workspaceId) {
      draft.value = exit.value.state.selected?.spaceKey ?? NoneChoice
      savedMessage.value =
        exit.value.state.selected === null
          ? 'Workspace Embedder set to none.'
          : `Selected ${exit.value.state.selected.model} (${exit.value.state.selected.revision}).`
    }

    registry.refresh(workspaceEmbedderAtom(workspaceId))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section id="finding-related-work" class="kitman-settings-section" aria-labelledby="finding-related-work-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="finding-related-work-heading">Finding related work</h2>
        <p>
          Select one Runner-reported Embedder space, or none, for this Workspace. Runners compute embeddings locally or
          through their own configured route; Kitman holds no provider key and makes no outbound embeddings calls.
        </p>
      </div>
      <span v-if="!canChange" class="kitman-settings-explanation">
        Only Workspace owners and admins can change this setting.
      </span>
    </div>

    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">
      Reading the Workspace Embedder setting…
    </p>
    <UAlert
      v-else-if="view.state === 'failed' || view.state === 'stale'"
      :color="view.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="
        view.state === 'failed'
          ? 'The Workspace Embedder setting could not be read'
          : 'The Workspace Embedder setting could not be read again'
      "
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />

    <template v-if="current !== undefined">
      <dl class="kitman-settings-rows kitman-settings-rows-detail">
        <div>
          <dt>
            <strong>Selected Embedder</strong>
            <span v-if="current.selected === null">
              None — finding related work uses lexical search only.
            </span>
            <span v-else>
              {{ current.selected.model }} · {{ current.selected.revision }} · {{ current.selected.dimensions }} dimensions
            </span>
          </dt>
          <dd class="flex flex-wrap items-center gap-2">
            <UBadge v-if="current.selected === null" color="neutral" variant="subtle" label="none" />
            <template v-else>
              <UBadge color="neutral" variant="subtle" :label="current.selected.state" />
              <UBadge
                :color="current.selected.onlineRunnerCount === 0 ? 'warning' : 'success'"
                variant="subtle"
                :label="
                  current.selected.onlineRunnerCount === 0
                    ? 'no Runner online'
                    : `${current.selected.onlineRunnerCount} Runner${current.selected.onlineRunnerCount === 1 ? '' : 's'} online`
                "
              />
            </template>
          </dd>
        </div>
      </dl>

      <div class="rounded-md border border-default p-4 text-sm space-y-2" aria-labelledby="embedder-disclosure-heading">
        <h3 id="embedder-disclosure-heading" class="font-medium text-highlighted">Where text goes</h3>
        <dl class="space-y-1 text-muted">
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
                current.disclosure.searchQueriesSent
                  ? EmbedderQueryDisclosure
                  : 'Not sent while no Embedder space is selected.'
              }}
            </dd>
          </div>
        </dl>
        <div v-if="current.selected !== null" class="space-y-1">
          <p class="font-medium text-highlighted">Reporting Runner routes</p>
          <p v-if="current.disclosure.runners.length === 0" class="text-muted">
            No Runners currently report the selected space.
          </p>
          <ul v-else class="list-disc pl-5 text-muted space-y-0.5">
            <li v-for="runner in current.disclosure.runners" :key="runner.runnerId">
              {{ runner.runnerName }} ({{ runner.online ? 'online' : 'offline' }})
              <template v-if="runner.routes.length > 0">
                · {{ runner.routes.map(routeLabel).join(', ') }}
              </template>
            </li>
          </ul>
        </div>
        <p class="text-xs text-muted">{{ current.disclosure.optOutNote }}</p>
        <div v-if="current.optedOutPrivateTeams.length > 0" class="pt-1 space-y-1">
          <p class="font-medium text-highlighted">Opted-out Private Teams</p>
          <ul class="list-disc pl-5 text-muted space-y-0.5">
            <li v-for="team in current.optedOutPrivateTeams" :key="team.teamId">
              {{ team.teamKey === undefined ? team.teamName : `${team.teamName} (${team.teamKey})` }}
            </li>
          </ul>
        </div>
      </div>

      <UAlert
        v-if="current.selected !== null && current.selected.onlineRunnerCount === 0"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        title="no Runner online"
        description="This space will backfill once a Runner that reports it returns online."
      />

      <form class="space-y-4" @submit.prevent="submit">
        <fieldset class="space-y-2" :disabled="!canChange || saving">
          <legend class="text-sm font-medium text-highlighted">Embedder space</legend>

          <label class="flex cursor-pointer items-start gap-3 rounded-md border border-default p-3 text-sm">
            <input
              v-model="draft"
              type="radio"
              name="workspace-embedder-space"
              :value="NoneChoice"
              :disabled="!canChange || saving"
              class="mt-1"
            />
            <span class="space-y-0.5">
              <strong class="block text-highlighted">None</strong>
              <span class="block text-muted">Do not embed Workspace text. Search stays lexical only.</span>
            </span>
          </label>

          <p v-if="current.spaces.length === 0" class="text-sm text-muted">
            No Embedder spaces have been reported by this Workspace's Runners yet.
          </p>

          <label
            v-for="space in current.spaces"
            :key="space.spaceKey"
            class="flex cursor-pointer items-start gap-3 rounded-md border border-default p-3 text-sm"
          >
            <input
              v-model="draft"
              type="radio"
              name="workspace-embedder-space"
              :value="space.spaceKey"
              :disabled="!canChange || saving"
              class="mt-1"
            />
            <span class="min-w-0 flex-1 space-y-1">
              <span class="flex flex-wrap items-center gap-2">
                <strong class="text-highlighted">{{ space.model }}</strong>
                <span class="text-muted">{{ space.revision }}</span>
                <span class="text-muted">{{ space.dimensions }} dimensions</span>
                <UBadge
                  :color="space.onlineRunnerCount === 0 ? 'warning' : 'success'"
                  variant="soft"
                  size="xs"
                  :label="runnerSummary(space)"
                />
              </span>
              <span v-if="space.onlineRunnerCount === 0" class="block text-xs text-warning">
                no Runner online — selecting this space will backfill once one returns.
              </span>
              <span v-if="space.routes.length > 0" class="block text-xs text-muted">
                Routes: {{ space.routes.map(routeLabel).join(', ') }}
              </span>
              <span v-if="space.runners.length > 0" class="block space-y-0.5 pt-1 text-xs text-muted">
                <span v-for="runner in space.runners" :key="runner.runnerId" class="block">
                  {{ runner.runnerName }} ({{ runner.online ? 'online' : 'offline' }})
                  <template v-if="runner.routes.length > 0">
                    · {{ runner.routes.map(routeLabel).join(', ') }}
                  </template>
                </span>
              </span>
              <span class="block truncate font-mono text-xs text-muted">{{ space.spaceKey }}</span>
            </span>
          </label>
        </fieldset>

        <div v-if="canChange" class="flex items-center gap-3">
          <UButton
            type="submit"
            label="Save embedder"
            :loading="saving"
            :disabled="!dirty || saving"
            :title="saving ? 'Wait for the Workspace Embedder to be saved' : dirty ? undefined : 'Nothing has changed'"
          />
        </div>

        <UAlert
          v-if="savedMessage"
          color="success"
          variant="soft"
          icon="i-lucide-circle-check"
          :title="savedMessage"
        />
        <UAlert
          v-if="saveError"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="Could not save the Workspace Embedder"
          :description="saveError"
          role="alert"
        />
      </form>
    </template>
  </section>
</template>
