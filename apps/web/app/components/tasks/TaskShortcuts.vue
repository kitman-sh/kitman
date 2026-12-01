<script setup lang="ts">
import { goShortcuts } from '~/utils/shortcut-keys'
import { taskListShortcuts } from '~/utils/task-list-keys'

const open = defineModel<boolean>('open', { required: true })

/** `shell` is the sheet the dashboard opens where the page has none of its own. */
const props = withDefaults(
  defineProps<{
    shortcuts?: readonly { readonly key: string; readonly label: string; readonly does: string; readonly control: string }[]
    shell?: boolean
  }>(),
  { shortcuts: () => taskListShortcuts, shell: false }
)

const characterKeysSwitch = useCharacterKeysSwitch()

const palette = useKeycapText(['meta', 'k'])

const anywhere = [
  { keys: ['meta', 'k'], does: 'Search or run a command', control: 'The search button' },
  ...goShortcuts.map(shortcut => ({
    keys: ['G', shortcut.key.toUpperCase()],
    does: `Go to ${shortcut.label}`,
    control: 'The sidebar'
  })),
  { keys: ['?'], does: 'Show these shortcuts', control: 'Keyboard shortcuts in the account menu' }
]

const onPage = computed(() => props.shortcuts.filter(shortcut => shortcut.key !== '?'))

onMounted(() => {
  if (!props.shell) pageSheets.value += 1
})

onBeforeUnmount(() => {
  if (!props.shell) pageSheets.value -= 1
})
</script>

<template>
  <UModal
    v-model:open="open"
    title="Keyboard shortcuts"
    description="Every shortcut has a control on the page that does the same."
    :ui="{ content: 'sm:max-w-2xl' }"
  >
    <template #body>
      <div class="space-y-6">
        <USwitch
          v-model="characterKeysSwitch"
          label="Single-key shortcuts"
          :description="`Letters and ? run shortcuts from the keyboard. Off, only ${palette} and Esc work, so typing never triggers anything by accident.`"
        />
        <section aria-labelledby="shortcuts-anywhere">
          <h3 id="shortcuts-anywhere" class="kitman-shortcuts-heading">Anywhere</h3>
          <table class="kitman-shortcuts">
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">Does</th>
                <th scope="col">Or use</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="shortcut in anywhere" :key="shortcut.does">
                <td class="whitespace-nowrap"><CommonKeycaps :keys="shortcut.keys" /></td>
                <td>{{ shortcut.does }}</td>
                <td class="text-muted">{{ shortcut.control }}</td>
              </tr>
            </tbody>
          </table>
        </section>
        <section v-if="!shell" aria-labelledby="shortcuts-page">
          <h3 id="shortcuts-page" class="kitman-shortcuts-heading">On this page</h3>
          <table class="kitman-shortcuts">
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">Does</th>
                <th scope="col">Or use</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="shortcut in onPage" :key="shortcut.key">
                <td><CommonKeycaps :keys="[shortcut.key]" /></td>
                <td>{{ shortcut.does }}</td>
                <td class="text-muted">{{ shortcut.control }}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
    </template>
  </UModal>
</template>
