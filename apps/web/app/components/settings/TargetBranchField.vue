<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  setTargetBranchAtom,
  targetBranchAtom,
  targetBranchDraft,
  targetBranchScopeKey,
  targetBranchWords,
  type TargetBranchScope
} from '~/utils/target-branch'

/** The branch a Project's, a Milestone's or a Task's work merges into; empty takes the next layer's. */
const props = defineProps<{ scope: TargetBranchScope; label: string }>()

const atom = () => targetBranchAtom(targetBranchScopeKey(props.scope))

const setting = useAtomValue(atom)

const view = computed(() => readView(setting.value))

const placeholder = computed(
  () =>
    ({
      project: "Each repository's default branch",
      milestone: `Its ${missionCopy.noun}'s, else the default branch`,
      task: `Its Milestone's or ${missionCopy.noun}'s, else the default branch`
    })[props.scope.kind]
)

const registry = injectRegistry()

const reload = () => registry.refresh(atom())

const save = useAtomSet(() => setTargetBranchAtom, { mode: 'promiseExit' })

const typed = ref('')

const saved = computed(() => readValue(view.value)?.targetBranch ?? null)

watch(saved, current => (typed.value = current ?? ''), { immediate: true })

const draft = computed(() => targetBranchDraft(typed.value))

const refused = computed(() => ('refused' in draft.value ? draft.value.refused : ''))

const unchanged = computed(() => 'targetBranch' in draft.value && draft.value.targetBranch === saved.value)

const saving = ref(false)

const failure = ref('')

const toast = useToast()

const store = async (targetBranch: string | null) => {
  saving.value = true

  const exit = await save({ scope: props.scope, targetBranch })

  saving.value = false
  failure.value = Exit.isFailure(exit) ? failureMessage(exit.cause) : ''
  reload()

  if (Exit.isSuccess(exit))
    toast.add({
      title: targetBranch === null ? 'Target branch cleared' : 'Target branch saved',
      color: 'success',
      icon: 'i-lucide-check'
    })
}

const submit = () => {
  if ('targetBranch' in draft.value) void store(draft.value.targetBranch)
}

const clear = () => {
  typed.value = ''
  void store(null)
}
</script>

<template>
  <div class="space-y-1">
    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading the target branch…</p>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The target branch could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <div v-else class="space-y-1">
      <UFormField :label="label" :help="targetBranchWords(scope.kind, saved)" :error="refused || undefined">
        <div class="flex flex-wrap items-center gap-2">
          <UInput
            v-model="typed"
            class="w-64 font-mono"
            :placeholder="placeholder"
            :disabled="saving"
            :aria-label="label"
            @keydown.enter.prevent="submit"
          />
          <UButton label="Save" color="neutral" variant="outline" :disabled="saving || unchanged || !!refused" :title="saving ? 'Wait until it is saved' : unchanged ? 'Change the branch first' : refused" @click="submit" />
          <UButton
            v-if="saved !== null"
            label="Clear"
            color="neutral"
            variant="ghost"
            :disabled="saving"
            :title="saving ? 'Wait until it is saved' : undefined"
            @click="clear"
          />
        </div>
      </UFormField>
    </div>
    <UAlert v-if="failure" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
  </div>
</template>
