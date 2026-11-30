<script setup lang="ts">
import type { ForgeKind } from '@kitman/core'
import { ForgeLabels, gitlabTokenPageUrl } from '@kitman/core/browser'
import { forgeTokenChoices, forgeTokenErrors } from '~/utils/forge-settings'

const emit = defineEmits<{ connected: [] }>()

const mutations = useSettingsMutations({ workspaceId: useSelectedWorkspaceId() })

const draft = reactive<{ provider: ForgeKind | undefined; baseUrl: string; accessToken: string }>({
  provider: undefined,
  baseUrl: '',
  accessToken: ''
})

const connectVariant = useMainActionVariant()

const submitted = ref(false)

const errors = computed(() => (submitted.value ? forgeTokenErrors(draft) : {}))

const example = computed(() => forgeTokenChoices.find(choice => choice.value === draft.provider)?.example)

const gitlabTokenPage = computed(() => {
  const host = URL.parse(draft.baseUrl.trim())?.hostname

  if (draft.provider !== 'gitlab' || !host) return undefined

  try {
    return gitlabTokenPageUrl(host)
  } catch {
    return undefined
  }
})

const failure = ref('')

const toast = useToast()

async function connect() {
  submitted.value = true
  failure.value = ''
  const invalid = (['provider', 'baseUrl', 'accessToken'] as const).find(field => forgeTokenErrors(draft)[field])
  const provider = draft.provider

  if (invalid !== undefined || provider === undefined) {
    document.getElementById(`onboarding-forge-${invalid ?? 'provider'}`)?.focus()

    return
  }

  try {
    await mutations.forgeConnect.mutateAsync({
      provider,
      baseUrl: draft.baseUrl.trim(),
      accessToken: draft.accessToken.trim()
    })
    toast.add({ title: `${ForgeLabels[provider]} connected`, color: 'success', icon: 'i-lucide-check' })
    emit('connected')
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'The forge could not be connected.'
  }
}
</script>

<template>
  <form class="grid gap-3" novalidate @submit.prevent="connect">
    <UFormField label="Forge" name="provider" required :error="errors.provider">
      <USelect
        id="onboarding-forge-provider"
        v-model="draft.provider"
        :items="forgeTokenChoices.map(choice => ({ label: choice.label, value: choice.value }))"
        placeholder="Choose a forge"
        class="w-full"
      />
    </UFormField>
    <UFormField label="Address" name="baseUrl" required :error="errors.baseUrl">
      <UInput
        id="onboarding-forge-baseUrl"
        v-model="draft.baseUrl"
        type="url"
        inputmode="url"
        :placeholder="`e.g. ${example ?? 'https://codeberg.org'}`"
        class="w-full"
      />
    </UFormField>
    <UFormField label="Access token" name="accessToken" required :error="errors.accessToken">
      <UInput
        id="onboarding-forge-accessToken"
        v-model="draft.accessToken"
        type="password"
        autocomplete="off"
        class="w-full"
      />
    </UFormField>
    <UButton
      v-if="gitlabTokenPage"
      :to="gitlabTokenPage"
      target="_blank"
      external
      label="Create the token on GitLab"
      icon="i-lucide-external-link"
      color="neutral"
      variant="link"
      class="justify-self-start px-0"
    />
    <p class="text-sm text-muted">
      Kitman reads the account the token belongs to, reaches only public addresses over verified TLS, and encrypts the
      token. It is never shown again.
    </p>
    <UButton type="submit" label="Connect" :variant="connectVariant" class="justify-self-start" :loading="mutations.forgeConnect.isPending.value" />
    <p v-if="failure" role="alert" class="text-sm text-error">{{ failure }}</p>
  </form>
</template>
