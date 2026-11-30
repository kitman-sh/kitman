<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { readValue, readView } from '~/utils/kitman-atoms'
import { networkHostChangeAtom, networkHostsAtom, type NetworkHostScope } from '~/utils/settings-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{
  readonly workspaceId: string
  readonly teamId?: string
  readonly repoBindings: readonly RepoBinding[]
  /** Whether the actor is a Workspace owner or admin, who may change any host. */
  readonly workspaceAdmin: boolean
}>()

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const memberOf = computed(
  () => new Set((readValue(readView(teams.value))?.items ?? []).filter(team => team.isMember).map(team => team.id))
)

const canChangeFor = (teamId: string | undefined) =>
  props.workspaceAdmin || (teamId !== undefined && memberOf.value.has(teamId))

const repoBindingId = ref('')

watch(
  () => props.repoBindings,
  bindings => {
    if (!bindings.some(binding => binding.id === repoBindingId.value)) repoBindingId.value = bindings[0]?.id ?? ''
  },
  { immediate: true }
)

const repoBinding = computed(() => props.repoBindings.find(binding => binding.id === repoBindingId.value))

const teamHosts = useAtomValue(() => networkHostsAtom(props.workspaceId)(props.teamId ? `team:${props.teamId}` : ''))

const repositoryHosts = useAtomValue(() => networkHostsAtom(props.workspaceId)(`repo-binding:${repoBindingId.value}`))

const lists = computed(() => [
  ...(props.teamId
    ? [
        {
          id: 'team',
          title: 'This Team',
          inSentence: 'this Team',
          scope: { teamId: props.teamId } satisfies NetworkHostScope,
          canChange: canChangeFor(props.teamId),
          items: readValue(readView(teamHosts.value))?.items ?? []
        }
      ]
    : []),
  ...(repoBinding.value
    ? [
        {
          id: 'repository',
          title: `${repoBinding.value.owner}/${repoBinding.value.name}`,
          inSentence: `${repoBinding.value.owner}/${repoBinding.value.name}`,
          scope: { repoBindingId: repoBinding.value.id } satisfies NetworkHostScope,
          canChange: canChangeFor(repoBinding.value.teamId),
          items: readValue(readView(repositoryHosts.value))?.items ?? []
        }
      ]
    : [])
])

const drafts = reactive<Record<string, string>>({ team: '', repository: '' })

const { run, pending, failure } = useAtomAction(networkHostChangeAtom)

async function add(list: { readonly id: string; readonly scope: NetworkHostScope }) {
  const host = drafts[list.id]?.trim() ?? ''

  if (await run({ kind: 'add', workspaceId: props.workspaceId, scope: list.scope, host })) drafts[list.id] = ''
}

function remove(scope: NetworkHostScope, host: string) {
  return run({ kind: 'remove', workspaceId: props.workspaceId, scope, host })
}
</script>

<template>
  <section id="network-hosts" class="kitman-settings-section" aria-labelledby="network-hosts-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="network-hosts-heading">Network hosts</h2>
        <p class="text-sm text-muted">
          Hosts a Team's agent Steps and checks, or a repository's, may reach besides Kitman, model providers, package
          registries and the repository's git host. A host never opens the network: only an Agent that declares
          <code>open</code> does. Every change is in the audit log.
        </p>
      </div>
    </div>
    <UFormField v-if="repoBindings.length > 1" label="Repository" class="mb-4">
      <USelect
        v-model="repoBindingId"
        :items="repoBindings.map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))"
      />
    </UFormField>
    <p v-if="lists.length === 0" class="text-sm text-muted">Choose a Team or bind a repository to allow it hosts.</p>
    <div v-for="list in lists" :key="list.id" class="mt-4">
      <h3 class="text-sm font-semibold">{{ list.title }}</h3>
      <ul class="kitman-settings-list" :aria-label="`Network hosts of ${list.title}`">
        <li v-for="allowed in list.items" :key="allowed.host">
          <div>
            <strong class="font-mono">{{ allowed.host }}</strong>
            <span>Added by {{ allowed.addedByActorId }} · <CommonTimestamp :at="allowed.addedAt" /></span>
          </div>
          <CommonConfirmAction
            v-if="list.canChange"
            label="Remove"
            :aria-label="`Remove ${allowed.host}`"
            :confirm-label="`Stop allowing ${allowed.host} for ${list.inSentence}`"
            :loading="pending"
            :disabled="pending"
            @confirm="remove(list.scope, allowed.host)"
          />
        </li>
        <li v-if="list.items.length === 0" class="text-sm text-muted">Only Kitman's defaults.</li>
      </ul>
      <form v-if="list.canChange" class="mt-3 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end" @submit.prevent="add(list)">
        <UFormField label="Host">
          <UInput v-model="drafts[list.id]" placeholder="e.g. github.com, example.com:8443 or *.example.com" class="w-full" />
        </UFormField>
        <UButton type="submit" label="Allow" variant="soft" :loading="pending" :disabled="!drafts[list.id]?.trim()" :title="!drafts[list.id]?.trim() ? 'Enter a host first' : undefined" />
      </form>
      <p v-else class="text-sm text-muted">Only Workspace owners and admins change a Workspace repository's hosts.</p>
    </div>
    <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
  </section>
</template>
