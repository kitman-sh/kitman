<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  normalizedAuthRedirectPath,
  socialSignInBody,
  type SignInProvider
} from '~~/shared/types/auth-session'

definePageMeta({
  layout: 'auth'
})

useSeoMeta({
  title: 'Sign in'
})

const route = useRoute()

const requestUrl = useRequestURL()

const apiBaseUrl = useKitmanApiBaseUrl()

const providerLabels: Record<SignInProvider, { readonly name: string; readonly icon: string }> = {
  github: { name: 'GitHub', icon: 'i-lucide-github' },
  gitlab: { name: 'GitLab', icon: 'i-lucide-gitlab' }
}

const providerOrder: readonly SignInProvider[] = ['gitlab', 'github']

const orderedProviders = computed(() => providerOrder.filter(provider => providers.value?.includes(provider)))

const lastProvider = useCookie<SignInProvider | null>('kitman:sign-in-provider', {
  default: () => null,
  sameSite: 'lax',
  secure: requestUrl.protocol === 'https:'
})

const returnedError = computed(() => RuntimeType.isString(route.query.error))

const providers = ref<readonly SignInProvider[] | null>(null)

const pendingProvider = ref<SignInProvider | null>(null)

const failure = ref<string | null>(null)

onMounted(async () => {
  try {
    const response = await browserFetchJson<{ readonly providers: readonly SignInProvider[] }>(
      'listSignInProviders',
      `${apiBaseUrl}/v1/sign-in-providers`
    )

    providers.value = response.providers
  } catch {
    failure.value = 'Kitman could not be reached. Refresh to try again.'
  }
})

async function signIn(provider: SignInProvider) {
  pendingProvider.value = provider
  failure.value = null

  const landing = route.query.redirect === undefined ? '/' : normalizedAuthRedirectPath(route.query.redirect)
  const callbackUrl = new URL(landing, window.location.origin).toString()
  lastProvider.value = provider

  try {
    const response = await browserFetchJson<{ readonly url?: string }>(
      'signInSocial',
      `${apiBaseUrl}/v1/auth/sign-in/social`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(socialSignInBody(provider, requestUrl.search, callbackUrl))
      }
    )

    if (response.url) window.location.assign(response.url)
  } catch {
    failure.value = 'Sign-in could not start. Try again.'
    pendingProvider.value = null
  }
}
</script>

<template>
  <main class="kitman-auth-shell grid min-h-svh place-items-center p-4">
    <section class="kitman-sign-in" aria-labelledby="sign-in-heading">
      <div class="flex items-center gap-2">
        <img class="size-8" src="/kitman-signal.svg" alt="">
        <strong class="text-lg text-highlighted">Kitman</strong>
      </div>
      <div class="grid gap-1">
        <h1 id="sign-in-heading" class="text-[1.375rem] font-semibold text-highlighted">Work with agents, side by side</h1>
        <p class="text-muted">Sign in with your forge account. Pending invitations are accepted for you.</p>
      </div>
      <UAlert
        v-if="returnedError"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-x"
        :title="lastProvider ? `${providerLabels[lastProvider].name} didn't sign you in` : 'Sign-in did not finish'"
        description="The authorization was cancelled or refused. Try again, or use another way in."
        role="alert"
      />
      <UButton
        v-for="(provider, index) in orderedProviders"
        :key="provider"
        :icon="providerLabels[provider].icon"
        :label="`Continue with ${providerLabels[provider].name}`"
        :color="index === 0 ? 'primary' : 'neutral'"
        :variant="index === 0 ? 'solid' : 'outline'"
        :loading="pendingProvider === provider"
        :disabled="pendingProvider !== null"
        :title="pendingProvider !== null && pendingProvider !== provider ? 'Wait for the other sign-in to start' : undefined"
        size="lg"
        block
        @click="signIn(provider)"
      />
      <p v-if="providers !== null && providers.length === 0" class="text-sm text-muted">
        No sign-in provider is configured. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, or GITLAB_CLIENT_ID and
        GITLAB_CLIENT_SECRET, for the API.
      </p>
      <p v-if="failure" role="alert" class="text-sm text-error">
        {{ failure }}
      </p>
      <p class="text-sm text-dimmed">
        Self-hosting? Point the CLI at your server with <code>kitman login --url</code>.
      </p>
    </section>
  </main>
</template>

<style scoped>
.kitman-sign-in {
  display: grid;
  gap: 1rem;
  width: min(25rem, 100%);
  border: 1px solid var(--kitman-border);
  border-radius: 0.75rem;
  background: var(--ui-bg);
  padding: 1.75rem;
}
</style>
