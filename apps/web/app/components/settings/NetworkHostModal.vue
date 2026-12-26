<script setup lang="ts">
import type { NetworkHostEffect } from '@kitman/core'
import { NetworkHost, networkHostsOverlap } from '@kitman/core/network-host'
import { guard } from '@kitman/core/schema'
import { networkHostChangeAtom, type SettingsNetworkHostScope } from '~/utils/settings-atoms'

const props = defineProps<{
  readonly workspaceId: string
  readonly scope: SettingsNetworkHostScope
  readonly effect: NetworkHostEffect
  /** The hosts allowed now at each level the scope reaches, with the level's name in a sentence. */
  readonly allowances: readonly { readonly host: string; readonly level: string }[]
}>()

const open = defineModel<boolean>('open', { required: true })

const isNetworkHost = guard(NetworkHost)

const host = ref('')

const typed = computed(() => host.value.trim())

const verb = computed(() => (props.effect === 'block' ? 'Block' : 'Allow'))

const ofWorkspace = computed(() => 'level' in props.scope)

const description = computed(() => {
  if (props.effect === 'block')
    return ofWorkspace.value
      ? 'Nothing below the Workspace can open it: no Team, repository, Run or Agent.'
      : 'Nothing below this Team can open it: no repository, Run or Agent.'

  return ofWorkspace.value
    ? "Every Team's agent Steps and checks may reach it, unless their Team blocks it."
    : "This Team's agent Steps and checks may reach it, unless the Workspace blocks it."
})

const invalid = computed(() => typed.value !== '' && !isNetworkHost(typed.value))

const disabledReason = computed(() =>
  typed.value === '' ? 'Enter a host first' : invalid.value ? 'Correct the host first' : undefined
)

const allowedNow = computed(() => {
  if (props.effect !== 'block' || disabledReason.value !== undefined) return undefined

  const levels = props.allowances
    .filter(allowance => networkHostsOverlap(allowance.host, typed.value))
    .map(allowance => allowance.level)

  return levels.length === 0
    ? undefined
    : new Intl.ListFormat('en').format([...new Set(levels)].toSorted((one, other) => one.localeCompare(other)))
})

const { run, pending, failure } = useAtomAction(networkHostChangeAtom)

watch(open, opened => {
  if (!opened) return

  host.value = ''
  failure.value = ''
})

async function submit() {
  if (disabledReason.value !== undefined || pending.value) return

  const saved = await run({
    kind: 'add',
    workspaceId: props.workspaceId,
    scope: props.scope,
    effect: props.effect,
    host: typed.value
  })

  if (saved) open.value = false
}
</script>

<template>
  <UModal v-model:open="open" :title="`${verb} a host`" :description="description" :dismissible="!pending">
    <template #body>
      <form id="network-host-form" class="space-y-4" @submit.prevent="submit">
        <UFormField
          label="Host"
          name="network-host"
          required
          :error="invalid ? 'Use a name such as example.com, example.com:8443 or *.example.com.' : undefined"
        >
          <UInput
            v-model="host"
            autofocus
            autocapitalize="off"
            autocomplete="off"
            spellcheck="false"
            placeholder="e.g. github.com, example.com:8443 or *.example.com"
            class="w-full"
          />
        </UFormField>
        <div v-if="effect === 'block'" role="status">
          <UAlert
            v-if="allowedNow"
            color="warning"
            variant="soft"
            icon="i-lucide-triangle-alert"
            :title="`Allowed now by ${allowedNow}`"
            description="The block wins over it."
          />
          <p v-if="ofWorkspace" class="mt-2 text-xs text-muted">Private Teams you are not in are not named.</p>
        </div>
        <UAlert
          v-if="failure"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          :title="effect === 'block' ? 'Not blocked' : 'Not allowed'"
          :description="failure"
          role="alert"
        />
      </form>
    </template>
    <template #footer>
      <UButton
        label="Cancel"
        color="neutral"
        variant="ghost"
        :disabled="pending"
        :title="pending ? 'Wait until the host is saved' : undefined"
        @click="open = false"
      />
      <UButton
        type="submit"
        form="network-host-form"
        :color="effect === 'block' ? 'error' : 'primary'"
        :label="disabledReason === undefined ? `${verb} ${typed}` : verb"
        :loading="pending"
        :disabled="disabledReason !== undefined"
        :title="disabledReason"
      />
    </template>
  </UModal>
</template>
