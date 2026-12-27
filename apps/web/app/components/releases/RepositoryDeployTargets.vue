<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { formatKitmanDate } from '~~/shared/types/date-format'
import {
  deployLoop,
  deployStatusColor,
  deployStatusWords,
  deployTargetsViewAtom,
  isRunnerReport,
  latestDeployWords,
  runningWords,
  waitingSummary
} from '~/utils/deploy-targets'
import { readInTurn, readValue, readView } from '~/utils/kitman-atoms'
import { contentsSummary } from '~/utils/releases'
import { taskLoopsAtom } from '~/utils/task-atoms'
import DeployFileLink from './DeployFileLink.vue'
import DeployRelease from './DeployRelease.vue'
import DeployTargetRunners from './DeployTargetRunners.vue'
import ReleaseContents from './ReleaseContents.vue'

const props = defineProps<{ workspaceId: string; repoBindingId: string }>()

const registry = injectRegistry()

const viewAtom = () => deployTargetsViewAtom(`${props.workspaceId}/${props.repoBindingId}`)

const read = useAtomValue(viewAtom)

const view = computed(() => readView(read.value))

const shown = computed(() => readValue(view.value))

const loops = useAtomValue(() => taskLoopsAtom(props.workspaceId)(shown.value?.teamId ?? ''))

const deployOffered = computed(
  () => readValue(readView(loops.value))?.items.some(loop => loop.id === deployLoop) ?? false
)

const reload = () => void readInTurn(registry, viewAtom())

const actorName = useActorName(() => props.workspaceId)

const namesRunners = computed(() => shown.value?.targets.some(target => target.runners !== undefined) === true)

useRunScopeLive({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  changed: event => namesRunners.value && isRunnerReport(event),
  refresh: reload
})

const formatTime = (time: string) => formatKitmanDate(time, 'dateTime')

useSeoMeta({ title: () => (shown.value === undefined ? 'Deploy Targets' : `Deploy Targets of ${shown.value.repository}`) })
</script>

<template>
  <div class="grid gap-8">
    <header class="kitman-page-heading">
      <div><h1 class="break-words">{{ view.state === 'failed' ? 'Deploy Targets' : (shown?.repository ?? 'Deploy Targets') }}</h1></div>
      <div class="kitman-page-actions">
        <UButton
          :to="`/releases/${encodeURIComponent(repoBindingId)}`"
          icon="i-lucide-tag"
          label="Releases"
          color="neutral"
          variant="outline"
        />
      </div>
    </header>

    <!-- A repository the person may not read is not found, and nothing of it shows. -->
    <UAlert
      v-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Deploy Targets could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <div v-else-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Deploy Targets">
      <USkeleton v-for="index in 3" :key="index" class="h-16" />
    </div>
    <template v-else-if="shown">
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing Deploy Targets as last read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />
      <UEmpty
        v-if="shown.targets.length === 0"
        icon="i-lucide-server"
        title="No Deploy Targets yet"
        description="A target shows here once the repository lists it in Settings or a deploy to it is recorded."
        :actions="[{ label: 'Open Settings', to: '/settings/releases' }]"
      />
      <section v-else class="grid gap-3" aria-labelledby="deploy-targets-heading">
        <h2 id="deploy-targets-heading" class="text-heading">Deploy Targets</h2>
        <ol class="kitman-resource-ledger">
          <li v-for="target in shown.targets" :key="target.target" class="kitman-resource-row" :data-target="target.target">
            <div class="kitman-resource-copy grid gap-4">
              <div class="grid gap-1">
                <p class="kitman-resource-kicker">{{ target.listed ? 'Listed' : 'Not listed' }} · {{ waitingSummary(target) }}</p>
                <h3 class="kitman-resource-title font-mono [overflow-wrap:anywhere]">{{ target.target }}</h3>
                <p class="flex flex-wrap items-center gap-2 text-sm" data-running>
                  <span class="[overflow-wrap:anywhere]">{{ runningWords(target, formatTime) }}</span>
                  <UBadge v-if="target.runningRelease?.prerelease" color="warning" variant="subtle" label="Prerelease" />
                  <span v-if="target.running && !target.runningRelease" class="text-meta text-(--kitman-ink-muted)">No Release of it recorded</span>
                  <ULink
                    v-if="target.runningRelease?.url"
                    :to="target.runningRelease.url"
                    target="_blank"
                    class="text-meta text-link hover:underline"
                    :aria-label="`${target.runningRelease.tag} on the forge`"
                  >
                    On the forge
                  </ULink>
                </p>
              </div>

              <section :aria-label="`Who deploys to ${target.target}`" class="grid gap-2">
                <h4 class="text-label text-(--kitman-ink-faint)">Runners</h4>
                <DeployTargetRunners :target="target" />
              </section>

              <section v-if="target.runners || target.approval" :aria-label="`Approved deploy files of ${target.target}`" class="grid gap-2 text-sm">
                <h4 class="text-label text-(--kitman-ink-faint)">Approved deploy files</h4>
                <template v-if="target.approval">
                  <p data-approved-by>
                    Approved by {{ actorName(target.approval.approvedByUserId) }} on {{ formatTime(target.approval.approvedAt) }}, at
                    <span class="font-mono [overflow-wrap:anywhere]">{{ target.approval.tag }}</span>
                  </p>
                  <ul class="grid gap-1">
                    <li v-for="file in target.approval.files" :key="file.path" class="flex min-w-0 flex-wrap gap-x-3" data-approved-file>
                      <span class="font-mono [overflow-wrap:anywhere]">{{ file.path }}</span>
                      <DeployFileLink :path="file.path" :version="file.version" prefix="As approved" />
                    </li>
                  </ul>
                </template>
                <p v-else class="text-muted">None yet. Its first deploy asks an owner or admin of the Workspace to approve them.</p>
              </section>

              <section :aria-label="`Waiting to reach ${target.target}`" class="grid gap-2">
                <h4 class="text-label text-(--kitman-ink-faint)">Not yet on {{ target.target }}</h4>
                <p v-if="target.waiting.length === 0" class="text-sm text-muted">Nothing cut since waits to reach it.</p>
                <ul v-else class="grid gap-3">
                  <li v-for="release in target.waiting" :key="release.id" class="grid gap-2 min-w-0" :data-waiting="release.tag">
                    <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <span class="font-mono font-semibold [overflow-wrap:anywhere]">{{ release.tag }}</span>
                      <UBadge v-if="release.prerelease" color="warning" variant="subtle" icon="i-lucide-flask-conical" label="Prerelease" />
                      <span class="text-meta text-(--kitman-ink-muted)">Published {{ formatTime(release.publishedAt) }}</span>
                      <span v-if="latestDeployWords(release, formatTime)" class="text-meta text-(--kitman-ink-muted)" data-latest-deploy>
                        {{ latestDeployWords(release, formatTime) }}
                      </span>
                      <DeployRelease v-if="deployOffered" :workspace-id="workspaceId" :view="shown" :target="target.target" :tag="release.tag" />
                    </div>
                    <details v-if="release.changeRequests.length > 0">
                      <summary class="cursor-pointer text-sm text-link">{{ contentsSummary(release.changeRequests) }}</summary>
                      <div class="mt-2">
                        <ReleaseContents :change-requests="release.changeRequests" :label="release.tag" />
                      </div>
                    </details>
                    <p v-else class="text-sm text-muted">
                      {{ release.state === 'read' ? 'No ChangeRequests you may see.' : 'Kitman has not read what it contains yet.' }}
                    </p>
                  </li>
                </ul>
                <p v-if="target.waitingTruncated" class="text-sm text-muted">Older Releases wait too.</p>
              </section>

              <section :aria-label="`Deploys to ${target.target}`" class="grid gap-2">
                <h4 class="text-label text-(--kitman-ink-faint)">Deploys</h4>
                <p v-if="target.history.length === 0" class="text-sm text-muted">No deploys recorded yet.</p>
                <ol v-else class="grid gap-2">
                  <li v-for="deploy in target.history" :key="deploy.id" class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm min-w-0">
                    <UBadge :color="deployStatusColor(deploy.status)" variant="subtle" :label="deployStatusWords(deploy.status)" />
                    <span class="font-mono [overflow-wrap:anywhere]">{{ deploy.tag }}</span>
                    <span class="text-meta text-(--kitman-ink-muted)">{{ formatTime(deploy.deployedAt) }}</span>
                    <span v-if="deploy.scriptTag && deploy.scriptTag !== deploy.tag" class="text-meta text-(--kitman-ink-muted) [overflow-wrap:anywhere]">with the script of {{ deploy.scriptTag }}</span>
                    <NuxtLink v-if="deploy.runId" :to="`/runs/${encodeURIComponent(deploy.runId)}`" class="text-meta text-link hover:underline" :aria-label="`The Run of the ${deploy.tag} deploy`">
                      Run
                    </NuxtLink>
                    <span v-if="deploy.detail" class="w-full min-w-0 text-meta text-(--kitman-ink-muted) [overflow-wrap:anywhere]">{{ deploy.detail }}</span>
                  </li>
                </ol>
                <p v-if="target.historyTruncated" class="text-sm text-muted">Older deploys are kept too.</p>
              </section>
            </div>
          </li>
        </ol>
      </section>
    </template>
  </div>
</template>
