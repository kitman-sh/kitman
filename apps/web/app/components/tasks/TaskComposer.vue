<script setup lang="ts">
import { commentOnTaskAtom } from '~/utils/task-atoms'
import { insertMention, mentionQueryAt } from '~/utils/mentions'

const props = defineProps<{
  taskId: string
  people: readonly { readonly id: string; readonly name: string }[]
  label: string
  placeholder: string
  submitLabel: string
  /** The thread entry this answers; the composer then stays in that thread. */
  replyTo?: string
}>()

const comment = useAtomAction(commentOnTaskAtom)

const draft = ref('')

const submitBlocked = computed(() => (draft.value.trim().length === 0 ? 'Write something first' : undefined))

const mentionsId = useId()

const composer = useTemplateRef<{ readonly textareaRef?: HTMLTextAreaElement }>('composer')

/** The `@name` being typed in the comment, while it is. */
const typed = ref<{ readonly start: number; readonly caret: number; readonly query: string }>()

const chosen = ref(0)

const matches = computed(() => {
  const query = typed.value?.query.toLocaleLowerCase()

  return query === undefined
    ? []
    : props.people.filter(person => person.name.toLocaleLowerCase().includes(query)).slice(0, 6)
})

const track = () => {
  const caret = composer.value?.textareaRef?.selectionStart ?? draft.value.length
  const found = mentionQueryAt(draft.value, caret)

  typed.value = found === undefined ? undefined : { ...found, caret }
  chosen.value = 0
}

const mention = (person: { readonly id: string; readonly name: string }) => {
  if (typed.value === undefined) return
  const next = insertMention(draft.value, typed.value, person)

  draft.value = next.text
  typed.value = undefined

  void nextTick(() => {
    composer.value?.textareaRef?.focus()
    composer.value?.textareaRef?.setSelectionRange(next.caret, next.caret)
  })
}

const completeKey = (event: KeyboardEvent) => {
  const count = matches.value.length

  if (count === 0 || event.metaKey || event.ctrlKey) return

  switch (event.key) {
    case 'ArrowDown':
      chosen.value = (chosen.value + 1) % count
      break
    case 'ArrowUp':
      chosen.value = (chosen.value + count - 1) % count
      break
    case 'Enter':
    case 'Tab': {
      const person = matches.value[chosen.value]

      if (person !== undefined) mention(person)
      break
    }

    case 'Escape':
      typed.value = undefined
      break
    default:
      return
  }

  event.preventDefault()
  event.stopPropagation()
}

const send = () => {
  if (draft.value.trim().length === 0 || comment.pending.value) return

  return comment
    .run({
      taskId: props.taskId,
      comment: {
        kind: 'note',
        content: draft.value.trim(),
        ...(props.replyTo === undefined ? undefined : { replyToEntryId: props.replyTo })
      }
    })
    .then(sent => {
      if (sent) draft.value = ''
    })
}

defineExpose({ focus: () => composer.value?.textareaRef?.focus() })
</script>

<template>
  <form class="kitman-composer" @submit.prevent="send">
    <UAlert
      v-if="comment.failure.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The comment was not posted"
      :description="comment.failure.value"
      role="alert"
    />
    <UTextarea
      ref="composer"
      v-model="draft"
      :data-reply-composer="replyTo === undefined ? '' : undefined"
      :rows="replyTo ? 2 : 3"
      autoresize
      variant="none"
      class="w-full"
      :placeholder="placeholder"
      :aria-label="label"
      aria-autocomplete="list"
      :aria-expanded="matches.length > 0"
      :aria-controls="mentionsId"
      @input="track"
      @click="track"
      @keydown="completeKey"
      @keydown.meta.enter.prevent="send"
      @keydown.ctrl.enter.prevent="send"
    />
    <ul
      v-if="matches.length > 0"
      :id="mentionsId"
      role="listbox"
      aria-label="People to mention"
      class="m-2 rounded-md border border-default bg-default p-1 text-sm"
    >
      <li
        v-for="(person, index) in matches"
        :key="person.id"
        role="option"
        :aria-selected="index === chosen"
        class="cursor-pointer rounded px-2 py-1"
        :class="{ 'bg-elevated': index === chosen }"
        @mousedown.prevent="mention(person)"
      >
        {{ person.name }}
      </li>
    </ul>
    <div class="kitman-composer-bar">
      <slot />
      <CommonShortcutTip :text="submitLabel" :keys="['meta', 'enter']">
        <UButton
          type="submit"
          size="sm"
          variant="soft"
          class="ms-auto"
          :loading="comment.pending.value"
          :disabled="submitBlocked !== undefined"
          :title="submitBlocked"
        >
          {{ submitLabel }}
        </UButton>
      </CommonShortcutTip>
    </div>
  </form>
</template>
