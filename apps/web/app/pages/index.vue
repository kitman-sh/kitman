<script setup lang="ts">
import { appDefaultPath } from '~~/shared/types/route-contract'
import { signInLanding } from '~/utils/sign-in-landing'

const workspaceId = useSelectedWorkspaceId()

const setup = useWorkspaceSetupQuery(workspaceId)

definePageMeta({ layout: 'auth' })

onMounted(() =>
  watch(
    () => [workspaceId.value, setup.data.value, setup.isError.value] as const,
    async ([workspace, data, failed]) => {
      if (data !== undefined) await navigateTo(signInLanding(data), { replace: true })
      else if (workspace === '' || failed) await navigateTo(appDefaultPath, { replace: true })
    },
    { immediate: true }
  )
)
</script>

<template>
  <div class="grid min-h-svh place-items-center" role="status">
    <span class="sr-only">Opening Kitman…</span>
  </div>
</template>
