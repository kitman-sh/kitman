<script setup lang="ts">
import type { ForgeConnection, RepoTokenPurpose } from '@kitman/core'
import { purposeDescriptions, type RepositoryAccess, tokenInstructions } from '~/utils/runner-access'
import { repoTokenChangeAtom } from '~/utils/settings-atoms'

const props = defineProps<{
  readonly workspaceId: string
  readonly connection: ForgeConnection
  readonly row: RepositoryAccess
  /** The one purpose whose token is replaced; without it, the person chooses among those that lack one. */
  readonly replaces?: RepoTokenPurpose
}>()

const emit = defineEmits<{ entered: [purpose: RepoTokenPurpose] }>()

const open = defineModel<boolean>('open', { required: true })

const purposes = computed(() => (props.replaces === undefined ? props.row.enterable : [props.replaces]))

const chosen = ref<RepoTokenPurpose>()

const missing = computed(() => {
  const { access } = props.row

  return access?.state === 'missing' ? purposes.value.find(value => access.purposes.some(of => of === value)) : undefined
})

const purpose = computed(() => chosen.value ?? missing.value ?? purposes.value[0] ?? 'fetch')

const token = ref('')

const instructions = computed(() => tokenInstructions(props.connection, props.row.binding, purpose.value))

const { run, pending, failure } = useAtomAction(() => repoTokenChangeAtom(props.connection.id))

const reset = () => {
  chosen.value = undefined
  token.value = ''
  failure.value = ''
}

watch(open, reset)

const choose = (next: RepoTokenPurpose) => {
  chosen.value = next
  failure.value = ''
}

const setOpen = (next: boolean) => {
  if (!pending.value) open.value = next
}

const blocked = computed(() => (token.value.trim() === '' ? 'Paste the token first' : undefined))

async function submit() {
  if (blocked.value !== undefined || pending.value) return

  const entered = purpose.value

  const saved = await run({
    kind: 'set',
    workspaceId: props.workspaceId,
    repoBindingId: props.row.binding.id,
    purpose: entered,
    token: token.value.trim()
  })

  if (!saved) return

  token.value = ''
  open.value = false
  emit('entered', entered)
}
</script>

<template>
  <UModal
    :open="open"
    :title="`${replaces === undefined ? 'Enter' : 'Replace'} the ${purpose} token of ${row.repository}`"
    description="Kitman asks GitLab what the token may do before it keeps it, encrypted. Nobody can read it back."
    :dismissible="!pending"
    @update:open="setOpen"
  >
    <template #body>
      <form id="gitlab-token-form" class="space-y-5" @submit.prevent="submit">
        <URadioGroup
          v-if="purposes.length > 1"
          :model-value="purpose"
          legend="Purpose"
          :items="purposes.map(value => ({ value, label: value, description: purposeDescriptions[value] }))"
          :disabled="pending"
          :ui="{ label: 'capitalize' }"
          @update:model-value="choose"
        />
        <p v-else class="text-sm">
          <strong>Purpose: {{ purpose }}.</strong> {{ purposeDescriptions[purpose] }}.
        </p>
        <div class="space-y-2 text-sm">
          <p v-if="instructions.fineGrained">
            In GitLab, make a fine-grained personal access token that reaches only the project
            <strong>{{ row.repository }}</strong>, with exactly these permissions:
          </p>
          <p v-else>
            In GitLab, make a project access token of <strong>{{ row.repository }}</strong> with this scope:
          </p>
          <ul class="list-disc space-y-1 ps-5" aria-label="Permissions to choose in GitLab">
            <li v-for="permission in instructions.permissions" :key="permission.id">
              <template v-if="permission.label">{{ permission.label }} (<code>{{ permission.id }}</code>)</template>
              <code v-else>{{ permission.id }}</code>
              <template v-if="permission.onAccount">, under User, so Kitman can check the token</template>
            </li>
          </ul>
          <p v-if="instructions.fineGrained" class="text-muted">
            Before GitLab 19.5, make it as {{ connection.externalAccountLogin ?? 'the account this connection uses' }}:
            only that account can see what the token may do.
          </p>
          <UButton
            :to="instructions.page"
            target="_blank"
            external
            :label="instructions.fineGrained ? 'Open the new token page on GitLab' : `Open the access tokens of ${row.repository} on GitLab`"
            icon="i-lucide-external-link"
            color="neutral"
            variant="link"
            class="px-0"
          />
        </div>
        <UFormField label="Token" name="gitlab-token" required>
          <UInput v-model="token" type="password" autocomplete="off" :disabled="pending" class="w-full" />
        </UFormField>
        <UAlert
          v-if="failure"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="Token not kept"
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
        :title="pending ? 'Wait until GitLab has answered' : undefined"
        @click="open = false"
      />
      <UButton
        type="submit"
        form="gitlab-token-form"
        :label="replaces === undefined ? 'Enter token' : 'Replace token'"
        :loading="pending"
        :disabled="blocked !== undefined || pending"
        :title="blocked"
      />
    </template>
  </UModal>
</template>
