<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import { BrowserRequestError, browserFetchJson } from '~/utils/browser-request'

const props = defineProps<{
  workspaceId: string
  /** Undefined until the Workspace loads; deleting asks for it typed again. */
  workspaceName?: string
  owner: boolean
}>()

const config = useRuntimeConfig()

const leaving = ref(false)

const failure = ref('')

const refusalCode = (error: Error) => {
  const cause = error instanceof BrowserRequestError ? error.cause : undefined
  const data = RuntimeType.isObject(cause) && cause !== null ? RuntimeType.jsonProperty(cause, 'data') : undefined

  return RuntimeType.isJsonObject(data) ? data.code : undefined
}

const leave = async () => {
  leaving.value = true
  failure.value = ''

  const left = await browserFetchJson('leaveWorkspace', `${config.public.kitmanApiBaseUrl}/v1/auth/organization/leave`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ organizationId: props.workspaceId })
  }).then(
    () => true,
    (error: Error) => {
      const code = refusalCode(error)

      // A retry after a failed cleanup: the person has already left.
      if (code === 'MEMBER_NOT_FOUND') return true

      failure.value =
        code === 'YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER'
          ? 'You are its only owner. Make someone else an owner first.'
          : 'You did not leave the Workspace. Try again.'

      return false
    }
  )

  leaving.value = false

  if (left) reloadNuxtApp({ path: '/' })
}

const confirmingDelete = ref(false)

const typedName = ref('')

const deleting = ref(false)

const deleteFailure = ref('')

const nameTyped = computed(
  () => props.workspaceName !== undefined && typedName.value.trim() === props.workspaceName.trim()
)

const refusalStatus = (error: Error) => {
  const cause = error instanceof BrowserRequestError ? error.cause : undefined

  return RuntimeType.isObject(cause) && cause !== null ? RuntimeType.jsonProperty(cause, 'status') : undefined
}

const deleteRefusals = new Map([
  [409, 'A legal hold keeps its data. Release the hold first.'],
  [403, 'Only a Workspace owner can delete it.'],
  [400, 'The name you typed no longer matches the Workspace. Close this and check its name.']
])

const closeDelete = () => {
  confirmingDelete.value = false
  typedName.value = ''
}

const remove = async () => {
  deleting.value = true
  deleteFailure.value = ''

  const deleted = await browserFetchJson(
    'deleteWorkspace',
    `${config.public.kitmanApiBaseUrl}/v1/workspaces/${encodeURIComponent(props.workspaceId)}`,
    {
      method: 'DELETE',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmation: typedName.value })
    }
  ).then(
    () => true,
    (error: Error) => {
      const status = refusalStatus(error)

      // Already gone: another owner deleted it, or this request's answer was lost.
      if (status === 404) return true

      deleteFailure.value =
        deleteRefusals.get(Number(status)) ??
        'The Workspace was not deleted. Try again.'

      return false
    }
  )

  deleting.value = false

  if (deleted) reloadNuxtApp({ path: '/' })
}
</script>

<template>
  <section id="danger-zone" class="kitman-settings-section" aria-labelledby="danger-zone-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="danger-zone-heading">Danger zone</h2>
      </div>
    </div>
    <dl class="kitman-settings-rows kitman-settings-rows-detail">
      <div>
        <dt><strong>Leave this Workspace</strong><span>You lose access to it until someone invites you again.</span></dt>
        <dd>
          <CommonConfirmAction
            icon="i-lucide-log-out"
            label="Leave Workspace"
            confirm-label="Leave, losing access"
            size="sm"
            :loading="leaving"
            @confirm="leave"
          />
        </dd>
      </div>
      <div>
        <dt>
          <strong>Delete this Workspace</strong>
          <span>Erases its Tasks, Runs, Runners, secrets and settings for everyone. Its audit trail and the record of its deletion are kept.</span>
        </dt>
        <dd>
          <CommonConfirmPrompt
            v-if="confirmingDelete"
            confirm-label="Delete forever"
            size="sm"
            :loading="deleting"
            :disabled="!nameTyped"
            disabled-reason="Type the Workspace name to confirm"
            @confirm="remove"
            @keep="closeDelete"
          >
            <UInput
              v-model="typedName"
              size="sm"
              :placeholder="workspaceName"
              :aria-label="`Type ${workspaceName} to confirm`"
            />
          </CommonConfirmPrompt>
          <UButton
            v-else
            icon="i-lucide-trash-2"
            label="Delete Workspace"
            color="error"
            variant="ghost"
            size="sm"
            :disabled="!owner || workspaceName === undefined"
            :title="!owner ? 'Only a Workspace owner can delete it' : workspaceName === undefined ? 'The Workspace did not load' : undefined"
            @click="confirmingDelete = true"
          />
        </dd>
      </div>
    </dl>
    <UAlert v-if="failure" color="error" variant="subtle" icon="i-lucide-circle-alert" title="Not left" :description="failure" role="alert" />
    <UAlert
      v-if="deleteFailure"
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      title="Not deleted"
      :description="deleteFailure"
      role="alert"
    />
  </section>
</template>
