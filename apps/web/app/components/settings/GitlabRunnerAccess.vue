<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { ForgeConnection, RepoBinding, RepoTokenPurpose } from '@kitman/core'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { readValue, readView } from '~/utils/kitman-atoms'
import { removalConsequence, type RepositoryAccess, repositoryAccessRows } from '~/utils/runner-access'
import { repoTokenChangeAtom, repoTokensAtom } from '~/utils/settings-atoms'

const props = defineProps<{
  readonly workspaceId: string
  readonly connection: ForgeConnection
  /** The repositories Runners reach through the connection. */
  readonly bindings: readonly RepoBinding[]
  readonly canChange: boolean
}>()

/** A token was entered or removed, so what the bindings say of Runners' access is out of date. */
const emit = defineEmits<{ changed: [] }>()

const ids = computed(() =>
  props.bindings
    .map(binding => binding.id)
    .toSorted()
    .join(',')
)

const tokens = useAtomValue(() => repoTokensAtom(props.workspaceId)(ids.value))

const view = computed(() => readView(tokens.value))

const now = useNow({ interval: 60_000 })

const rows = computed(() =>
  repositoryAccessRows(
    props.bindings,
    readValue(view.value) ?? new Map(),
    props.connection.makesRunnerTokens,
    now.value.getTime()
  )
)

const actorName = useActorName(() => props.workspaceId)

const entering = shallowRef<{ readonly repoBindingId: string; readonly replaces?: RepoTokenPurpose }>()

const enteringRow = computed(() => rows.value.find(row => row.binding.id === entering.value?.repoBindingId))

const modalOpen = ref(false)

const enter = (row: RepositoryAccess, replaces?: RepoTokenPurpose) => {
  entering.value = { repoBindingId: row.binding.id, ...(replaces === undefined ? undefined : { replaces }) }
  modalOpen.value = true
}

const { run, failure } = useAtomAction(() => repoTokenChangeAtom(props.connection.id))

const { busy, send, sending, waitReason } = useSender()

const tokenKey = (row: RepositoryAccess, purpose: RepoTokenPurpose) => `${row.binding.id}/${purpose}`

async function remove(row: RepositoryAccess, purpose: RepoTokenPurpose) {
  const removed = await send(tokenKey(row, purpose), () =>
    run({ kind: 'remove', workspaceId: props.workspaceId, repoBindingId: row.binding.id, purpose })
  )

  if (removed) emit('changed')
}
</script>

<template>
  <section class="w-full min-w-0" :aria-label="`How Runners reach the repositories at ${connection.host}`">
    <h3 class="text-sm font-semibold">How Runners reach its repositories</h3>
    <p v-if="connection.makesRunnerTokens === undefined" class="mt-1 text-sm text-muted">
      Kitman has not read this GitLab's version yet, so it cannot say which token a repository takes.
    </p>
    <div v-if="view.state === 'loading'" class="mt-2 space-y-2" role="status" aria-label="Reading the repositories' tokens">
      <USkeleton v-for="index in Math.min(bindings.length, 3)" :key="index" class="h-10 w-full" />
    </div>
    <ul v-else class="kitman-settings-list mt-2" :aria-label="`Runner access at ${connection.host}`">
      <li v-for="row in rows" :key="row.binding.id" class="flex-wrap">
        <div class="min-w-64 flex-1">
          <strong>{{ row.repository }}</strong>
          <span v-if="row.access === undefined">Not known yet</span>
          <span v-else-if="row.access.state === 'made'" class="kitman-forge-status" data-tone="success">
            Kitman makes a token for each piece of work
          </span>
          <span v-else-if="row.access.state === 'missing'" class="kitman-forge-status" data-tone="warning">
            Token missing{{ row.missingFor ? ` for ${row.missingFor}` : '' }}
          </span>
          <span v-else-if="row.access.state === 'connection'" class="kitman-forge-status" data-tone="warning">
            Uses the connection's own token until {{ formatKitmanDate(row.access.endsAt, 'date') }}
          </span>
          <span v-else-if="row.tokens === undefined" class="kitman-forge-status" data-tone="success">Token entered</span>
          <span v-if="row.tokens === undefined" class="text-error">Its entered tokens could not be read.</span>
          <div v-for="token in row.tokens" :key="token.purpose" class="flex flex-wrap items-baseline gap-x-3">
            <span class="kitman-forge-status" :data-tone="token.ended ? 'warning' : 'success'">
              Token entered by {{ actorName(token.enteredByUserId) }} for {{ token.purpose }},
              {{
                token.endsAt === undefined
                  ? 'with no end'
                  : `${token.ended ? 'ended' : 'ends'} ${formatKitmanDate(token.endsAt, 'date')}`
              }}
            </span>
            <template v-if="canChange">
              <UButton
                v-if="connection.makesRunnerTokens !== undefined && !row.enterable.includes(token.purpose)"
                label="Replace"
                size="xs"
                color="neutral"
                variant="ghost"
                :aria-label="`Replace the ${token.purpose} token of ${row.repository}`"
                :disabled="busy"
                :title="waitReason('')"
                @click="enter(row, token.purpose)"
              />
              <CommonConfirmAction
                label="Remove"
                :aria-label="`Remove the ${token.purpose} token of ${row.repository}`"
                :confirm-label="`Remove the ${token.purpose} token of ${row.repository}`"
                :warning="removalConsequence(row, token, connection.makesRunnerTokens)"
                :loading="sending(tokenKey(row, token.purpose))"
                :disabled="busy"
                :disabled-reason="waitReason(tokenKey(row, token.purpose))"
                @confirm="remove(row, token.purpose)"
              />
            </template>
          </div>
        </div>
        <UButton
          v-if="canChange && row.tokens !== undefined && row.enterable.length > 0"
          label="Enter token"
          size="sm"
          :color="row.access?.state === 'missing' || row.access?.state === 'connection' ? 'primary' : 'neutral'"
          :variant="row.access?.state === 'missing' || row.access?.state === 'connection' ? 'soft' : 'ghost'"
          :aria-label="`Enter token for ${row.repository}`"
          :disabled="busy"
          :title="waitReason('')"
          @click="enter(row)"
        />
      </li>
    </ul>
    <p v-if="!canChange" class="mt-2 text-sm text-muted">Only Workspace owners and admins enter tokens.</p>
    <UAlert
      v-if="failure"
      class="mt-3"
      color="error"
      variant="soft"
      title="Token not removed"
      :description="failure"
      role="alert"
    />
    <SettingsGitlabTokenModal
      v-if="canChange && enteringRow"
      v-model:open="modalOpen"
      :workspace-id="workspaceId"
      :connection="connection"
      :row="enteringRow"
      :replaces="entering?.replaces"
      @entered="emit('changed')"
    />
  </section>
</template>
