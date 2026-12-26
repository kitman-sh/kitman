<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { NetworkHostEffect, NetworkHostSummary } from '@kitman/core'
import { isHostBlocked } from '@kitman/core/network-host'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  networkHostChangeAtom,
  networkHostsAtom,
  repositoryConfigsAtom,
  type SettingsNetworkHostScope
} from '~/utils/settings-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{
  readonly workspaceId: string
  /** A Team's page, which shows the Workspace's hosts read-only; without one or empty, the Workspace's page. */
  readonly teamId?: string
  /** Whether the actor is a Workspace owner or admin, who may change any host. */
  readonly workspaceAdmin: boolean
}>()

const pageTeam = computed(() => props.teamId || undefined)

const registry = injectRegistry()

const hosts = useAtomValue(() => networkHostsAtom(props.workspaceId))

const view = computed(() => readView(hosts.value))

const reload = () => registry.refresh(networkHostsAtom(props.workspaceId))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamList = computed(() => readValue(readView(teams.value))?.items ?? [])

const canChange = (teamId: string | undefined) =>
  props.workspaceAdmin || (teamId !== undefined && teamList.value.some(team => team.id === teamId && team.isMember))

const scopeOf = (teamId: string | undefined): SettingsNetworkHostScope =>
  teamId === undefined ? { level: 'workspace' } : { teamId }

const pageScope = computed(() => scopeOf(pageTeam.value))

const teamName = (teamId: string) => teamList.value.find(team => team.id === teamId)?.name ?? 'A Team'

const levelInSentence = (teamId: string | undefined) => (teamId === undefined ? 'the Workspace' : teamName(teamId))

const actorName = useActorName(() => props.workspaceId)

const shownOnPage = ({ teamId }: { readonly teamId?: string | undefined }) =>
  pageTeam.value === undefined || teamId === undefined || teamId === pageTeam.value

const listed = computed(() => (readValue(view.value)?.items ?? []).filter(shownOnPage))

const blocks = computed(() => listed.value.filter(item => item.effect === 'block'))

/** The level whose block wins over an allowance: the Workspace's, else that of the Team it is read for. */
const blockOver = (allowed: NetworkHostSummary) => {
  const team = allowed.teamId ?? pageTeam.value
  const covering = blocks.value.filter(block => isHostBlocked([block.host], allowed.host))

  return (
    covering.find(block => block.teamId === undefined) ??
    covering.find(block => team !== undefined && block.teamId === team)
  )
}

const rows = computed(() =>
  listed.value
    .map(item => {
      const block = item.effect === 'allow' ? blockOver(item) : undefined

      return {
        ...item,
        key: [props.workspaceId, item.teamId ?? '', item.effect, item.host].join('/'),
        blocked: item.effect === 'block' || block !== undefined,
        blockedBy: block === undefined ? undefined : levelInSentence(block.teamId),
        level: item.teamId === undefined ? 'Workspace' : teamName(item.teamId),
        inSentence: levelInSentence(item.teamId),
        removable: (pageTeam.value === undefined || item.teamId === pageTeam.value) && canChange(item.teamId)
      }
    })
    .toSorted((one, other) => one.host.localeCompare(other.host))
)

const configs = useAtomValue(() => repositoryConfigsAtom(props.workspaceId))

const configsView = computed(() => readView(configs.value))

const repositories = computed(() =>
  (readValue(configsView.value) ?? [])
    .filter(shownOnPage)
    .toSorted((one, other) => one.repository.localeCompare(other.repository))
)

const nothingListed = computed(() => rows.value.length === 0 && repositories.value.length === 0)

const reading = computed(
  () => view.value.state === 'loading' || (rows.value.length === 0 && configsView.value.state === 'loading')
)

const allowances = computed(() =>
  listed.value
    .filter(item => item.effect === 'allow')
    .map(item => ({ host: item.host, level: levelInSentence(item.teamId) }))
)

const adding = ref(false)

const addedEffect = ref<NetworkHostEffect>('allow')

const startAdding = (effect: NetworkHostEffect) => {
  addedEffect.value = effect
  adding.value = true
}

const { run, failure } = useAtomAction(networkHostChangeAtom)

const { busy, send, sending, waitReason } = useSender()

const removing = ref<string>()

const page = computed(() => `${props.workspaceId}/${pageTeam.value ?? ''}`)

watch(page, () => {
  removing.value = undefined
  failure.value = ''
})

const removeButton = (row: { readonly key: string }) => `remove-${row.key}`

const focusRemove = (row: { readonly key: string }) =>
  nextTick(() => document.getElementById(removeButton(row))?.focus())

const keep = (row: { readonly key: string }) => {
  removing.value = undefined

  return focusRemove(row)
}

const remove = async (row: { readonly key: string } & NetworkHostSummary) => {
  const askedOn = page.value

  removing.value = undefined

  const removed = await send(row.key, () =>
    run({
      kind: 'remove',
      workspaceId: props.workspaceId,
      scope: scopeOf(row.teamId),
      effect: row.effect,
      host: row.host
    })
  )

  if (removed) return

  if (page.value !== askedOn) {
    failure.value = ''

    return
  }

  const focusMovedOn = document.activeElement !== null && document.activeElement !== document.body

  if (!focusMovedOn) await focusRemove(row)
}
</script>

<template>
  <section id="network-hosts" class="kitman-settings-section min-w-0" aria-labelledby="network-hosts-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="network-hosts-heading">Network hosts</h2>
        <p>
          Hosts agent Steps and checks may reach besides Kitman, model providers, package registries and the
          repository's git host, and hosts they may never reach. A block wins over every allowance. A host never opens
          the network: only an Agent that declares <code>open</code> does. Every change is in the audit log.
        </p>
      </div>
      <div v-if="canChange(pageTeam) && (view.state === 'ready' || view.state === 'stale')" class="flex shrink-0 flex-wrap gap-2">
        <UButton
          label="Allow a host"
          size="sm"
          variant="soft"
          icon="i-lucide-plus"
          :disabled="busy"
          :title="waitReason('add')"
          @click="startAdding('allow')"
        />
        <UButton
          label="Block a host"
          size="sm"
          color="neutral"
          variant="outline"
          icon="i-lucide-ban"
          :disabled="busy"
          :title="waitReason('add')"
          @click="startAdding('block')"
        />
      </div>
    </div>
    <div v-if="reading && view.state !== 'failed'" class="space-y-2" role="status" aria-label="Reading the network hosts">
      <USkeleton v-for="index in 3" :key="index" class="h-9" />
    </div>
    <UAlert
      v-if="view.state === 'failed' || view.state === 'stale'"
      class="mb-3"
      :color="view.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="view.state === 'failed' ? 'The network hosts could not be read' : 'Showing the network hosts as last read'"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <template v-if="!reading && (view.state === 'ready' || view.state === 'stale')">
      <div v-if="nothingListed" class="kitman-settings-empty">
        <UIcon name="i-lucide-globe" aria-hidden="true" />
        <div>
          <strong>No hosts yet</strong>
          <p>Agent Steps and checks reach only Kitman's defaults and the hosts a repository or an Agent names.</p>
        </div>
      </div>
      <div v-else class="@container overflow-x-auto rounded-xl border border-default">
        <table class="w-full border-collapse text-left text-sm" aria-labelledby="network-hosts-heading">
          <thead>
            <tr class="border-b border-default text-xs text-muted">
              <th scope="col" class="px-3 py-2 font-medium">Host</th>
              <th scope="col" class="px-3 py-2 font-medium">Access</th>
              <th scope="col" class="px-3 py-2 font-medium @max-xl:hidden">Level</th>
              <th scope="col" class="whitespace-nowrap px-3 py-2 font-medium @max-xl:hidden">Approved by</th>
              <th scope="col" class="px-3 py-2 font-medium @max-xl:hidden">Date</th>
              <th scope="col" class="px-3 py-2"><span class="sr-only">Change</span></th>
            </tr>
          </thead>
          <tbody>
            <template v-for="row in rows" :key="row.key">
              <tr class="border-b border-default last:border-b-0">
                <th scope="row" class="px-3 py-2 text-xs font-medium @max-xl:wrap-anywhere">
                  <span class="font-mono">{{ row.host }}</span>
                  <span class="mt-1 block font-normal text-muted @xl:hidden">
                    {{ row.level }}, {{ actorName(row.addedByActorId, row.addedByActorType) }}, <CommonTimestamp :at="row.addedAt" />
                  </span>
                </th>
                <td class="min-w-28 px-3 py-2">
                  <UBadge
                    :color="row.blocked ? 'error' : 'success'"
                    variant="subtle"
                    size="sm"
                    :icon="row.blocked ? 'i-lucide-ban' : 'i-lucide-check'"
                    :label="row.blocked ? 'Blocked' : 'Allowed'"
                  />
                  <span v-if="row.blockedBy" class="mt-1 block text-xs text-muted">
                    Allowed here, but {{ row.blockedBy }} blocks it
                  </span>
                </td>
                <td class="px-3 py-2 @max-xl:hidden">{{ row.level }}</td>
                <td class="whitespace-nowrap px-3 py-2 @max-xl:hidden">{{ actorName(row.addedByActorId, row.addedByActorType) }}</td>
                <td class="px-3 py-2 text-muted @max-xl:hidden"><CommonTimestamp :at="row.addedAt" /></td>
                <td class="px-3 py-2 text-right">
                  <UButton
                    v-if="row.removable && removing !== row.key"
                    :id="removeButton(row)"
                    label="Remove"
                    size="xs"
                    color="error"
                    variant="ghost"
                    :aria-label="`Remove the ${row.effect === 'block' ? 'block on' : 'allowance of'} ${row.host} of ${row.inSentence}`"
                    :loading="sending(row.key)"
                    :disabled="busy"
                    :title="waitReason(row.key)"
                    @click="removing = row.key"
                  />
                </td>
              </tr>
              <tr v-if="row.removable && removing === row.key" class="border-b border-default last:border-b-0">
                <td colspan="6" class="px-3 py-2">
                  <CommonConfirmPrompt
                    :confirm-label="`Stop ${row.effect === 'block' ? 'blocking' : 'allowing'} ${row.host} for ${row.inSentence}`"
                    note="Applies from the next connection."
                    :loading="sending(row.key)"
                    :disabled="busy"
                    :disabled-reason="waitReason(row.key)"
                    @confirm="remove(row)"
                    @keep="keep(row)"
                  />
                </td>
              </tr>
            </template>
            <tr v-for="config in repositories" :key="config.id" class="border-b border-default last:border-b-0">
              <th scope="row" class="px-3 py-2 text-xs font-medium @max-xl:wrap-anywhere">
                Hosts in
                <a v-if="config.link" :href="config.link" target="_blank" rel="noopener" class="font-mono text-primary underline underline-offset-2">kitman.config.ts</a>
                <code v-else>kitman.config.ts</code>
                <span class="mt-1 block font-normal text-muted @xl:hidden">
                  {{ config.repository }}, changes as its code merges
                </span>
              </th>
              <td class="min-w-28 px-3 py-2">
                <UBadge color="success" variant="subtle" size="sm" icon="i-lucide-check" label="Allowed" />
                <span class="mt-1 block text-xs text-muted">
                  Unless a level blocks them
                </span>
              </td>
              <td class="px-3 py-2 @max-xl:hidden">{{ config.repository }}</td>
              <td colspan="3" class="px-3 py-2 text-muted @max-xl:hidden">Changes as its code merges</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <p v-if="configsView.state === 'failed'" class="mt-3 text-sm text-warning" role="status">
      The repositories could not be read, so the hosts their kitman.config.ts names are not shown.
    </p>
    <p v-if="pageTeam === undefined && !workspaceAdmin" class="mt-3 text-sm text-muted">
      Only Workspace owners and admins change the Workspace's hosts.
    </p>
    <p v-else-if="pageTeam !== undefined" class="mt-3 text-sm text-muted">
      <template v-if="!canChange(pageTeam)">Only the Team's members and Workspace owners and admins change its hosts. </template>
      The Workspace's hosts apply here too, and change in the Workspace's settings.
    </p>
    <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not removed" :description="failure" role="alert" />
    <SettingsNetworkHostModal
      v-model:open="adding"
      :workspace-id="workspaceId"
      :scope="pageScope"
      :effect="addedEffect"
      :allowances="allowances"
    />
  </section>
</template>
