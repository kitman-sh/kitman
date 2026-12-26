<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { mergeTurnResource } from '@kitman/core/resource-claim'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { readValue, readView } from '~/utils/kitman-atoms'
import { heldMergeTurns } from '~/utils/merge-turns'
import { claimHoldAtom, claimReleaseAtom, claimsAtom } from '~/utils/settings-atoms'

/** A branch's merge turn held by hand: Conductor merges nothing into it until it is let go. */
const props = defineProps<{ readonly workspaceId: string; readonly repoBindings: readonly RepoBinding[] }>()

const claims = useAtomValue(() => claimsAtom(props.workspaceId))

const held = computed(() => heldMergeTurns(readValue(readView(claims.value))?.items ?? [], props.repoBindings))

const repoBindingId = ref('')

const branch = ref('')

const reason = ref('')

watch(
  () => props.repoBindings,
  bindings => {
    if (!bindings.some(binding => binding.id === repoBindingId.value)) repoBindingId.value = bindings[0]?.id ?? ''
  },
  { immediate: true }
)

watch(
  repoBindingId,
  id => (branch.value = props.repoBindings.find(binding => binding.id === id)?.defaultTargetBranch ?? ''),
  { immediate: true }
)

const holding = useAtomAction(() => claimHoldAtom(props.workspaceId))

const releasing = useAtomAction(() => claimReleaseAtom(props.workspaceId))

const releaseReasons = reactive<Record<string, string>>({})

async function hold() {
  if (await holding.run({ resource: mergeTurnResource(repoBindingId.value, branch.value.trim()), reason: reason.value.trim() }))
    reason.value = ''
}

async function letGo(resource: string) {
  if (await releasing.run({ resource, reason: (releaseReasons[resource] ?? '').trim() })) releaseReasons[resource] = ''
}
</script>

<template>
  <section class="kitman-settings-section" aria-labelledby="merge-turns-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="merge-turns-heading">Merge turns</h2>
        <p>
          Hold a branch's merge turn while a candidate stabilises: Conductor merges nothing into it, and waits saying who
          holds it and why, until you let it go. The oldest waiting Run merges first. Let one ChangeRequest through with
          <code>kitman cr merge-through</code>.
        </p>
      </div>
    </div>
    <p v-if="repoBindings.length === 0" class="text-sm text-muted">Bind a repository to hold its merge turns.</p>
    <template v-else>
      <form class="flex flex-wrap items-end gap-2" @submit.prevent="hold">
        <UFormField label="Repository">
          <USelect
            v-model="repoBindingId"
            :items="repoBindings.map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))"
          />
        </UFormField>
        <UFormField label="Branch">
          <UInput v-model="branch" aria-label="Branch to hold" />
        </UFormField>
        <UFormField label="Why">
          <UInput v-model="reason" placeholder="0.14.0-rc.1 is cut; fixes only" aria-label="Why hold it" />
        </UFormField>
        <UButton
          type="submit"
          label="Hold merge turn"
          icon="i-lucide-lock"
          variant="soft"
          :loading="holding.pending.value"
          :disabled="!branch.trim() || !reason.trim()"
          :title="!branch.trim() ? 'Name the branch first' : !reason.trim() ? 'Say why you hold it first' : undefined"
        />
      </form>
      <UAlert
        v-if="holding.failure.value"
        class="mt-3"
        color="error"
        variant="soft"
        title="Not held"
        :description="holding.failure.value"
        role="alert"
      />
      <ul class="kitman-settings-list mt-4" aria-label="Held merge turns">
        <li v-for="turn in held" :key="turn.resource">
          <div>
            <strong>{{ turn.repository }} · <span class="font-mono">{{ turn.branch }}</span></strong>
            <span>
              Held by {{ turn.heldBy.name ?? turn.heldBy.actorId }} since {{ formatKitmanDate(turn.heldBy.heldAt) }}:
              {{ turn.heldBy.reason }}
              <template v-if="turn.waiting"> · {{ turn.waiting }} waiting</template>
            </span>
            <span v-if="turn.heldBy.letThrough.length" class="text-muted">
              Letting through {{ turn.heldBy.letThrough.join(', ') }}
            </span>
          </div>
          <form class="flex items-end gap-2" @submit.prevent="letGo(turn.resource)">
            <UInput
              v-model="releaseReasons[turn.resource]"
              size="xs"
              placeholder="Why let it go"
              :aria-label="`Why let ${turn.branch} go`"
            />
            <UButton
              type="submit"
              label="Let go"
              size="xs"
              color="warning"
              variant="ghost"
              :loading="releasing.pending.value"
              :disabled="!(releaseReasons[turn.resource] ?? '').trim()"
              :title="!(releaseReasons[turn.resource] ?? '').trim() ? 'Say why you let it go first' : undefined"
            />
          </form>
        </li>
        <li v-if="held.length === 0" class="text-sm text-muted">No merge turn is held.</li>
      </ul>
      <UAlert
        v-if="releasing.failure.value"
        class="mt-3"
        color="error"
        variant="soft"
        title="Not let go"
        :description="releasing.failure.value"
        role="alert"
      />
    </template>
  </section>
</template>
