<script setup lang="ts">
import type { Me } from '@kitman/core'
import {
  browserTimeZone,
  imagePreview,
  profileDraft,
  profileEdit,
  timeZoneChoices,
  type ProfileDraft
} from '~/utils/profile-settings'

const props = defineProps<{ me: Me | undefined }>()

const human = computed(() => (props.me?.actorType === 'human' ? props.me : undefined))

const email = computed(() => human.value?.email ?? '')

const draft = reactive<ProfileDraft>({ name: '', image: '', timezone: '' })

const submitted = ref(false)

const save = useProfileMutation()

const fill = () => Object.assign(draft, profileDraft(human.value ?? {}))

const reset = () => {
  fill()
  submitted.value = false
  save.reset()
}

const untouchedSince = (profile: NonNullable<typeof human.value>) => {
  const since = profileEdit(profile, draft)

  return since.ok && Object.keys(since.update).length === 0
}

// A refetch keeps what the person is typing; another person's profile starts afresh.
watch(
  human,
  (next, previous) => {
    if (previous === undefined || next?.userId !== previous.userId) reset()
    else if (untouchedSince(previous)) fill()
  },
  { immediate: true }
)

const edit = computed(() => profileEdit(human.value ?? {}, draft))

const errors = computed(() => (submitted.value && !edit.value.ok ? edit.value.errors : {}))

const dirty = computed(() => !edit.value.ok || Object.keys(edit.value.update).length > 0)

const toast = useToast()

const timeZones = computed(() => timeZoneChoices(draft.timezone))

const localTimeZone = ref('')

onMounted(() => {
  localTimeZone.value = browserTimeZone()
})

const saveReason = computed(() => {
  if (save.isPending.value) return undefined

  return dirty.value ? undefined : 'Change a field first'
})

const failure = computed(() =>
  save.error.value ? 'Your profile was not saved. Your changes are still here; try again.' : ''
)

const submit = async () => {
  submitted.value = true

  if (!edit.value.ok || Object.keys(edit.value.update).length === 0) return

  await save.mutateAsync(edit.value.update).then(
    () => {
      submitted.value = false
      toast.add({ title: 'Profile saved', color: 'success', icon: 'i-lucide-check' })
    },
    () => undefined
  )
}
</script>

<template>
  <section id="profile" class="kitman-settings-section" aria-labelledby="profile-settings-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="profile-settings-heading">Your profile</h2>
        <p>How you appear to the people in your Workspaces.</p>
      </div>
    </div>
    <form v-if="human" class="grid max-w-xl gap-4" novalidate @submit.prevent="submit">
      <div class="flex items-start gap-4">
        <UAvatar :src="imagePreview(draft.image)" :alt="draft.name.trim() || human.userId" size="3xl" />
        <UFormField
          label="Avatar"
          name="image"
          hint="Optional"
          help="The http or https address of an image."
          :error="errors.image"
          class="min-w-0 flex-1"
        >
          <UInput v-model="draft.image" type="url" placeholder="https://" autocomplete="photo" class="w-full" />
        </UFormField>
      </div>
      <UFormField label="Display name" name="name" required :error="errors.name">
        <UInput v-model="draft.name" autocomplete="name" class="w-full" />
      </UFormField>
      <UFormField label="Email" name="email" help="You sign in with it.">
        <UInput
          :model-value="email"
          type="email"
          readonly
          title="Kitman cannot change a sign-in email yet, because it cannot verify the new address"
          class="w-full"
        />
      </UFormField>
      <UFormField label="Time zone" name="timezone" :error="errors.timezone">
        <div class="flex flex-wrap items-center gap-2">
          <USelectMenu v-model="draft.timezone" :items="timeZones" placeholder="Not set" class="min-w-64 flex-1" />
          <UButton
            v-if="localTimeZone && draft.timezone !== localTimeZone"
            :label="`Use ${localTimeZone}`"
            color="neutral"
            variant="ghost"
            size="sm"
            @click="draft.timezone = localTimeZone"
          />
        </div>
      </UFormField>
      <UAlert v-if="failure" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="failure" role="alert" />
      <div class="flex gap-2">
        <UButton
          type="submit"
          label="Save profile"
          :loading="save.isPending.value"
          :disabled="saveReason !== undefined"
          :title="saveReason"
        />
        <UButton
          label="Discard changes"
          color="neutral"
          variant="ghost"
          :disabled="!dirty || save.isPending.value"
          :title="save.isPending.value ? 'Wait for your profile to be saved' : dirty ? undefined : 'Nothing has changed'"
          @click="reset"
        />
      </div>
    </form>
    <p v-else class="kitman-settings-explanation">Agent identities cannot edit human profile data.</p>
  </section>
</template>
