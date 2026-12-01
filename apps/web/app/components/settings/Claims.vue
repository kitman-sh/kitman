<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { claimReleaseAtom, claimsAtom } from '~/utils/settings-atoms'

const props = defineProps<{ readonly workspaceId: string }>()

const claims = useAtomValue(() => claimsAtom(props.workspaceId))

const read = computed(() => readValue(readView(claims.value)))

/** A claim as held: in its Workspace, by its Run, so a prompt never carries over to another holder. */
const claimKey = (claim: { readonly resource: string; readonly runId?: string }) =>
  JSON.stringify([props.workspaceId, claim.resource, claim.runId])

const reasons = reactive(new Map<string, string>())

const releasing = ref<string>()

const sentFor = ref<string>()

const list = useTemplateRef<HTMLElement>('list')

watch(
  () => props.workspaceId,
  () => {
    reasons.clear()
    releasing.value = undefined
  }
)

const { run, pending, failure } = useAtomAction(() => claimReleaseAtom(props.workspaceId))

const reasonFor = (key: string) => (reasons.get(key) ?? '').trim()

const focusTrigger = (resource: string) =>
  nextTick(() => document.querySelector<HTMLElement>(`[data-claim-actions="${CSS.escape(resource)}"]`)?.focus())

const releaseMenu = (key: string) => [
  [{ label: 'Release', icon: 'i-lucide-lock-open', color: 'error' as const, onSelect: () => (releasing.value = key) }]
]

const keep = (key: string, resource: string) => {
  releasing.value = undefined
  reasons.delete(key)

  return focusTrigger(resource)
}

const releaseOnEnter = (key: string, resource: string, event: KeyboardEvent) => {
  if (event.isComposing || event.keyCode === 229) return

  event.preventDefault()

  return release(key, resource)
}

async function release(key: string, resource: string) {
  if (!reasonFor(key) || pending.value) return

  sentFor.value = key

  const released = await run({ resource, reason: reasonFor(key) })

  sentFor.value = undefined

  if (!released) return

  reasons.delete(key)

  // Another row's prompt, opened while this one was sent, stays open.
  if (releasing.value !== key) return

  releasing.value = undefined
  await nextTick()
  list.value?.focus()
}
</script>


<template>
  <div class="mt-4">
    <ul ref="list" class="kitman-settings-list" aria-label="Held resources" tabindex="-1">
      <li v-for="claim in read?.items ?? []" :key="claim.resource">
        <div>
          <strong class="font-mono">{{ claim.resource }}</strong>
          <span v-if="claim.heldBy">
            Held by {{ claim.heldBy.name ?? claim.heldBy.actorId }} since <CommonTimestamp :at="claim.heldBy.heldAt" />:
            {{ claim.heldBy.reason }}
          </span>
          <span v-if="claim.runId">
            <NuxtLink :to="`/runs/${claim.runId}`" class="underline">{{ claim.loopId }}</NuxtLink>
            · {{ claim.runStatus }}<template v-if="claim.claimedAt"> · since <CommonTimestamp :at="claim.claimedAt" /></template>
          </span>
          <span v-if="claim.waiting.length">{{ claim.waiting.length }} waiting</span>
          <span v-if="claim.keptAt" class="text-warning">Kept after it {{ claim.runStatus }}: {{ claim.keptReason ?? 'no reason given' }}</span>
        </div>
        <CommonConfirmPrompt
          v-if="releasing === claimKey(claim)"
          :confirm-label="`Release ${claim.resource}; a Run waiting for it, if any, takes it next`"
          :loading="sentFor === claimKey(claim)"
          :disabled="!reasonFor(claimKey(claim)) || pending"
          :disabled-reason="pending && sentFor !== claimKey(claim) ? 'Wait for the other release to finish' : 'Say why you let it go first'"
          @confirm="release(claimKey(claim), claim.resource)"
          @keep="keep(claimKey(claim), claim.resource)"
        >
          <label :for="`claim-reason-${claim.resource}`" class="text-xs font-medium">Why let {{ claim.resource }} go</label>
          <UInput
            :id="`claim-reason-${claim.resource}`"
            :model-value="reasons.get(claimKey(claim)) ?? ''"
            size="xs"
            placeholder="e.g. Held by a crashed Run"
            :data-claim-reason="claim.resource"
            @update:model-value="value => reasons.set(claimKey(claim), String(value))"
            @keydown.enter="releaseOnEnter(claimKey(claim), claim.resource, $event)"
          />
        </CommonConfirmPrompt>
        <UDropdownMenu v-else :items="releaseMenu(claimKey(claim))">
          <UButton
            icon="i-lucide-ellipsis"
            size="xs"
            color="neutral"
            variant="ghost"
            :aria-label="`Actions for ${claim.resource}`"
            :data-claim-actions="claim.resource"
          />
        </UDropdownMenu>
      </li>
      <li v-if="read && read.items.length === 0" class="text-sm text-muted">No resources are held.</li>
    </ul>
    <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not released" :description="failure" role="alert" />
  </div>
</template>
