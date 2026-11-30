<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import * as RuntimeType from '@kitman/core/runtime-type'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  comparedPair,
  contentsSummary,
  releaseDeployState,
  releaseFacts,
  repositoryReleasePagesAtom,
  repositoryReleasesAtom,
  unreleasedAtom,
  unreleasedSince,
  type ReleaseFilter
} from '~/utils/releases'
import ReleaseComparison from './ReleaseComparison.vue'
import ReleaseContents from './ReleaseContents.vue'

const props = defineProps<{ workspaceId: string; repoBindingId: string }>()

const route = useRoute()

const registry = injectRegistry()

const fullOnly = computed({
  get: () => route.query.full === '1',
  set: value => navigateTo({ query: { ...route.query, full: value ? '1' : undefined } }, { replace: true })
})

const filter = computed((): ReleaseFilter => (fullOnly.value ? 'full' : 'all'))

const listKey = computed(() => `${props.workspaceId}/${props.repoBindingId}/${filter.value}` as const)

const releasesAtom = () => repositoryReleasesAtom(listKey.value)

const releases = useAtomValue(releasesAtom)

const view = computed(() => readView(releases.value))

const pages = useLaterPages(
  () => repositoryReleasePagesAtom(listKey.value),
  () => view.value
)

const waitingAtom = () => unreleasedAtom(`${props.workspaceId}/${props.repoBindingId}`)

const unreleased = useAtomValue(waitingAtom)

const unreleasedView = computed(() => readView(unreleased.value))

const failure = computed(() =>
  view.value.state === 'failed'
    ? view.value.message
    : unreleasedView.value.state === 'failed'
      ? unreleasedView.value.message
      : undefined
)

const branches = computed(() => readValue(unreleasedView.value)?.branches ?? [])

const reload = () => {
  registry.refresh(releasesAtom())
  registry.refresh(waitingAtom())
}

const queryText = (key: string) => {
  const value = route.query[key]

  return RuntimeType.isString(value) && value !== '' ? value : undefined
}

const shown = computed(() => readValue(view.value)?.items ?? [])

const repository = computed(() => readValue(unreleasedView.value)?.repository ?? readValue(view.value)?.items[0]?.repository)

const pair = computed(() => comparedPair(shown.value, queryText('from'), queryText('to')))

const choose = (key: 'from' | 'to', value: string) =>
  navigateTo({ query: { ...route.query, from: pair.value?.from, to: pair.value?.to, [key]: value } }, { replace: true })

useSeoMeta({ title: () => (repository.value === undefined ? 'Releases' : `Releases of ${repository.value}`) })
</script>

<template>
  <div class="grid gap-8">
    <header class="kitman-page-heading">
      <div><h1 class="break-words">{{ failure === undefined ? (repository ?? 'Releases') : 'Releases' }}</h1></div>
      <div class="kitman-page-actions flex flex-wrap items-center gap-3">
        <USwitch v-if="failure === undefined" v-model="fullOnly" label="Full versions only" />
        <UButton
          :to="`/deploy-targets/${encodeURIComponent(repoBindingId)}`"
          icon="i-lucide-server"
          label="Deploy Targets"
          color="neutral"
          variant="outline"
        />
      </div>
    </header>

    <!-- A repository the person may not read is not found, and nothing of it shows. -->
    <UAlert
      v-if="failure !== undefined"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Releases could not be read"
      :description="failure"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <div v-else-if="view.state === 'loading' || unreleasedView.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Releases">
      <USkeleton v-for="index in 3" :key="index" class="h-16" />
    </div>
    <template v-else>
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing Releases as last read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />

      <section aria-labelledby="waiting-heading" class="grid gap-3">
        <h2 id="waiting-heading" class="text-heading">Merged, not released</h2>
        <ol class="kitman-resource-ledger" aria-label="Branches">
          <li v-for="branch in branches" :key="branch.branch" class="kitman-resource-row">
            <div class="kitman-resource-copy grid gap-2">
              <p class="kitman-resource-kicker">
                {{ unreleasedSince(branch) }} ·
                {{ contentsSummary(branch.changeRequests) }}{{ branch.truncated ? ', and more' : '' }}
              </p>
              <h3 class="kitman-resource-title flex flex-wrap items-center gap-2">
                <span class="font-mono break-all">{{ branch.branch }}</span>
                <UBadge v-if="branch.default" color="neutral" variant="subtle" label="Default branch" />
              </h3>
              <p v-if="branch.mayBeReleased" class="text-sm text-muted">Some may already be released: Kitman lacks what a Release published after they merged contains, or which commit they merged as.</p>
              <ReleaseContents :change-requests="branch.changeRequests" :label="branch.branch" />
              <p v-if="branch.changeRequests.length === 0" class="text-sm text-muted">Nothing merged waits for a Release.</p>
            </div>
          </li>
        </ol>
      </section>

      <section aria-labelledby="releases-heading" class="grid gap-3">
        <h2 id="releases-heading" class="text-heading">Releases</h2>
        <p v-if="shown.length === 0" class="text-sm text-muted">
          {{ fullOnly ? 'No full versions yet. Turn off Full versions only to see prereleases.' : 'No Releases yet.' }}
        </p>
        <ol v-else class="kitman-resource-ledger">
          <li v-for="release in shown" :key="release.id" class="kitman-resource-row">
            <div class="kitman-resource-copy grid gap-2">
              <p class="kitman-resource-kicker">
                {{ formatKitmanDate(release.publishedAt, 'dateTime') }} · {{ contentsSummary(release.changeRequests) }}
              </p>
              <h3 class="kitman-resource-title flex flex-wrap items-center gap-2">
                <span class="break-all">{{ release.tag }}</span>
                <UBadge v-if="release.prerelease" color="warning" variant="subtle" icon="i-lucide-flask-conical" label="Prerelease" />
                <span v-if="release.title && release.title !== release.tag" class="text-body font-normal text-(--kitman-ink-muted)">{{ release.title }}</span>
              </h3>
              <dl class="kitman-resource-facts">
                <div v-for="fact in releaseFacts(release)" :key="fact.label" class="kitman-resource-fact">
                  <dt class="inline">{{ fact.label }}</dt>
                  <dd class="inline"><strong class="font-mono break-all">{{ fact.value }}</strong></dd>
                </div>
              </dl>
              <ul v-if="release.deployTargets.length > 0" class="flex flex-wrap gap-2" :aria-label="`Where ${release.tag} is deployed`">
                <li v-for="deployed in release.deployTargets" :key="deployed.target">
                  <UBadge :color="deployed.since ? 'success' : 'neutral'" variant="subtle" class="[overflow-wrap:anywhere] whitespace-normal">
                    {{ deployed.target }} {{ releaseDeployState(deployed, formatKitmanDate) }}
                  </UBadge>
                </li>
              </ul>
              <details v-if="release.notes !== '' || release.changeRequests.length > 0">
                <summary class="cursor-pointer text-sm text-(--kitman-primary)">What is in {{ release.tag }}</summary>
                <div class="mt-2 grid gap-3">
                  <ReleaseContents :change-requests="release.changeRequests" :label="release.tag" />
                  <MarkdownText v-if="release.notes !== ''" :text="release.notes" />
                </div>
              </details>
            </div>
            <div class="kitman-resource-actions">
              <UButton
                v-if="release.runId"
                :to="`/runs/${encodeURIComponent(release.runId)}`"
                icon="i-lucide-activity"
                label="Run"
                color="neutral"
                variant="soft"
                :aria-label="`The Run that cut ${release.tag}`"
              />
              <UButton
                v-if="release.url"
                :to="release.url"
                target="_blank"
                icon="i-lucide-external-link"
                label="On the forge"
                color="neutral"
                variant="soft"
                :aria-label="`${release.tag} on the forge`"
              />
            </div>
          </li>
        </ol>
        <div v-if="pages.nextCursor.value">
          <UButton label="Show older Releases" color="neutral" variant="outline" :loading="pages.loading.value" @click="pages.loadMore" />
        </div>
      </section>

      <section v-if="pair" aria-labelledby="compare-heading" class="grid gap-3">
        <h2 id="compare-heading" class="text-heading">Compare</h2>
        <ReleaseComparison :workspace-id="workspaceId" :from="pair.from" :to="pair.to" :listed="shown" @choose="choose" />
      </section>
    </template>
  </div>
</template>
