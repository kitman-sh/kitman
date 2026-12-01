<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { ownerMoveAtom } from '~/utils/owner-atoms'
import { secretChangeAtom, secretsAtom } from '~/utils/settings-atoms'

const props = defineProps<{
  readonly workspaceId: string
  /** A Team's Secrets; without one, the Workspace's. */
  readonly teamId?: string
  readonly title: string
  readonly canChange: boolean
}>()

const secrets = useAtomValue(() => secretsAtom(props.workspaceId)(props.teamId ?? ''))

const read = computed(() => readValue(readView(secrets.value)))

const listed = computed(() =>
  (read.value?.items ?? []).filter(secret => (props.teamId ? secret.teamId === props.teamId : secret.scope === 'workspace'))
)

const actorName = useActorName(() => props.workspaceId)

const draft = reactive({ name: '', value: '', hosts: '' })

const setBlocked = computed(() =>
  !draft.name.trim() ? 'Name the Secret first' : !draft.value ? 'Enter its value first' : undefined
)

/** The hosts typed, split on commas and spaces; none keeps a replaced Secret's hosts. */
const draftHosts = computed(() => draft.hosts.split(/[\s,]+/).filter(host => host !== ''))

const { run, failure } = useAtomAction(() => secretChangeAtom(props.workspaceId)(props.teamId ?? ''))

const { busy, send, sending, waitReason } = useSender()

async function set() {
  const hosts = draftHosts.value

  if (await send('set', () => run({ kind: 'set', name: draft.name.trim(), value: draft.value, ...(hosts.length === 0 ? undefined : { hosts }) })))
    Object.assign(draft, { name: '', value: '', hosts: '' })
}

function remove(name: string) {
  return send(`delete:${name}`, () => run({ kind: 'delete', name }))
}

const moving = useAtomAction(ownerMoveAtom)

function move(name: string, team: string | null) {
  return moving.run({ kind: 'secret', workspaceId: props.workspaceId, name, from: props.teamId ?? '', team })
}
</script>

<template>
  <div class="mt-4">
    <h3 class="text-sm font-semibold">{{ title }}</h3>
    <ul class="kitman-settings-list" :aria-label="title">
      <li v-for="secret in listed" :key="`${secret.teamId ?? ''}/${secret.name}`">
        <div>
          <strong class="font-mono">{{ secret.name }}</strong>
          <span>Set by {{ actorName(secret.setByActorId, secret.setByActorType) }} · <CommonTimestamp :at="secret.setAt" /></span>
          <span v-if="secret.hosts.length > 0">A Step may send it only to {{ secret.hosts.join(', ') }}</span>
          <span v-else class="text-warning">No hosts, so no agent Step may take it. Set it again with its hosts.</span>
        </div>
        <OwnerSelect
          v-if="canChange"
          :workspace-id="workspaceId"
          :owner="teamId"
          :label="`Owner of ${secret.name}`"
          :disabled="moving.pending.value"
          @move="team => move(secret.name, team)"
        />
        <CommonConfirmAction
          v-if="canChange"
          label="Delete"
          :aria-label="`Delete ${secret.name}`"
          :confirm-label="`Delete ${secret.name}; its value cannot be recovered`"
          :loading="sending(`delete:${secret.name}`)"
          :disabled="busy"
          :disabled-reason="waitReason(`delete:${secret.name}`)"
          @confirm="remove(secret.name)"
        />
      </li>
      <li v-if="read && listed.length === 0" class="text-sm text-muted">No Secrets yet.</li>
    </ul>
    <form v-if="canChange" class="mt-4 grid gap-3 sm:grid-cols-[14rem_1fr_1fr_auto] sm:items-start" @submit.prevent="set">
      <UFormField label="Name"><UInput v-model="draft.name" placeholder="e.g. GRAFANA_TOKEN" class="w-full" /></UFormField>
      <UFormField label="Value">
        <UInput v-model="draft.value" type="password" autocomplete="off" placeholder="Never shown again" class="w-full" />
      </UFormField>
      <UFormField label="Hosts" help="Where a Step may send it, such as api.github.com. Left empty, a replaced Secret keeps its hosts.">
        <UInput v-model="draft.hosts" placeholder="e.g. api.example.com, *.example.net" class="w-full" />
      </UFormField>
      <UButton type="submit" label="Set" variant="soft" class="sm:mt-6" :loading="sending('set')" :disabled="setBlocked !== undefined || busy" :title="setBlocked ?? waitReason('set')" />
    </form>
    <p v-else class="text-sm text-muted">Only Workspace owners and admins change the Workspace's Secrets.</p>
    <UAlert
      v-if="failure || moving.failure.value"
      class="mt-3"
      color="error"
      variant="soft"
      title="Not saved"
      :description="failure || moving.failure.value"
      role="alert"
    />
  </div>
</template>
