<script setup lang="ts">
import type { TaskThreadEntry, TaskThreadReaction } from '@kitman/core'
import { TaskThreadReactions } from '@kitman/core/task'
import { reactToEntryAtom } from '~/utils/task-atoms'
import { reactionEmoji, reactionLabel, reactionName } from '~/utils/task-view'

const props = defineProps<{
  workspaceId: string
  entry: TaskThreadEntry
  me: string | undefined
  nameOf: (actorId: string) => string
}>()

const react = useAtomAction(reactToEntryAtom)

const toast = useToast()

const given = computed(() =>
  (props.entry.reactions ?? []).map(({ reaction, actors }) => {
    const mine = actors.some(actor => actor.actorId === props.me)

    return {
      reaction,
      mine,
      name: reactionName(reaction, actors.length, mine),
      who: new Intl.ListFormat('en', { type: 'conjunction' }).format(
        actors.map(actor => (actor.actorId === props.me ? 'you' : props.nameOf(actor.actorId)))
      ),
      count: actors.length
    }
  })
)

const isMine = (reaction: TaskThreadReaction) => given.value.some(item => item.reaction === reaction && item.mine)

const pickerOpen = ref(false)

const toggle = (reaction: TaskThreadReaction) => {
  pickerOpen.value = false

  return react
    .run({
      workspaceId: props.workspaceId,
      taskId: props.entry.taskId,
      entryId: props.entry.id,
      reaction: { reaction, reacted: !isMine(reaction) }
    })
    .then(done => {
      if (!done)
        toast.add({
          title: 'The reaction was not saved',
          description: react.failure.value,
          color: 'error',
          icon: 'i-lucide-circle-alert'
        })
    })
}
</script>

<template>
  <div class="kitman-reacts" role="group" aria-label="Reactions">
    <button
      v-for="item in given"
      :key="item.reaction"
      type="button"
      class="kitman-react"
      :aria-pressed="item.mine"
      :aria-label="item.name"
      :title="item.who"
      @click="toggle(item.reaction)"
    >
      <span aria-hidden="true">{{ reactionEmoji(item.reaction) }} {{ item.count }}</span>
    </button>
    <UPopover v-model:open="pickerOpen">
      <button type="button" class="kitman-react" aria-label="Add reaction">
        <UIcon name="i-lucide-smile-plus" class="size-3.5 align-[-2px]" aria-hidden="true" />
      </button>
      <template #content>
        <div class="kitman-react-picker" role="group" aria-label="Reactions to add">
          <button
            v-for="reaction in TaskThreadReactions"
            :key="reaction"
            type="button"
            class="kitman-react-pick"
            :aria-pressed="isMine(reaction)"
            :aria-label="reactionLabel(reaction)"
            @click="toggle(reaction)"
          >
            <span aria-hidden="true">{{ reactionEmoji(reaction) }}</span>
          </button>
        </div>
      </template>
    </UPopover>
  </div>
</template>
