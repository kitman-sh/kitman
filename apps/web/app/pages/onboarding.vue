<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import { isWorkspaceAdmin } from '~~/shared/types/settings'
import { selectedWorkspaceName } from '~~/shared/types/selection-labels'
import { appDefaultPath } from '~~/shared/types/route-contract'
import { kitmanRequest } from '~/utils/browser-request'
import { onboardingView } from '~/utils/setup-steps'

const route = useRoute()

const config = useRuntimeConfig()

const workspaceId = useSelectedWorkspaceId()

const personId = useSignedInPersonId(workspaceId)

useLiveInvalidation(workspaceId, personId)

const setup = useWorkspaceSetupQuery(workspaceId)

const authSession = useAuthSessionQuery(workspaceId)

const workspaces = useWorkspaceDirectoryQuery(computed(() => (workspaceId.value ? [workspaceId.value] : [])))

const workspaceName = computed(() => selectedWorkspaceName(workspaceId.value, workspaces.data.value ?? []))

const requestedStep = computed(() => (RuntimeType.isString(route.query.step) ? route.query.step : undefined))

const view = computed(() => (setup.data.value ? onboardingView(setup.data.value, requestedStep.value) : undefined))

const marked = ref(false)

watch(
  () => setup.data.value?.onboardingSeenAt,
  async seenAt => {
    if (seenAt !== null || marked.value || workspaceId.value === '') return

    marked.value = true
    await kitmanRequest(
      'markOnboardingSeen',
      createKitmanClient(config.public.kitmanApiBaseUrl).markOnboardingSeen(workspaceId.value)
    )
    await setup.refetch()
  },
  { immediate: true }
)

useSeoMeta({ title: () => `Set up ${workspaceName.value}` })

definePageMeta({ layout: 'auth' })
</script>

<template>
  <div class="kitman-onboarding-page">
    <header class="kitman-onboarding-page-header">
      <CommonKitman class="kitman-onboarding-dog wag-slow blink" ground="var(--kitman-side)" />
      <h1>Set up {{ workspaceName }}</h1>
      <UButton :to="appDefaultPath" label="Finish later" color="neutral" variant="ghost" size="sm" class="ms-auto" />
    </header>
    <main>
      <UAlert
        v-if="setup.isError.value"
        color="error"
        variant="soft"
        title="Setup state could not be read"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: () => setup.refetch() }]"
        role="alert"
      />
      <div v-else-if="setup.isPending.value" class="grid gap-4" aria-label="Loading setup">
        <USkeleton class="h-40 w-full" />
        <USkeleton class="h-64 w-full" />
      </div>
      <OnboardingFlow
        v-else-if="setup.data.value && view"
        :setup="setup.data.value"
        :view="view"
        :workspace-name="workspaceName"
        :admin="isWorkspaceAdmin(authSession.data.value)"
        @changed="setup.refetch()"
      />
    </main>
  </div>
</template>

<style scoped>
.kitman-onboarding-page {
  display: grid;
  gap: 1.25rem;
  width: min(40rem, 100%);
  margin-inline: auto;
  padding: 1.5rem 1rem 3rem;
}

.kitman-onboarding-page-header {
  display: flex;
  align-items: center;
  gap: 0.625rem;
}

.kitman-onboarding-page-header h1 {
  font-size: 1.75rem;
  font-weight: 800;
  letter-spacing: -0.02em;
  line-height: 1.1;
  color: var(--ui-text-highlighted);
}

.kitman-onboarding-dog {
  width: 4.5rem;
}
</style>
