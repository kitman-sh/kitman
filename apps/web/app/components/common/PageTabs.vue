<script setup lang="ts">
import type { TabsItem } from '@nuxt/ui'

export interface PageTabLink {
  readonly label: string
  readonly to: string
  readonly active: boolean
}

const props = withDefaults(
  defineProps<{
    /** The tab list's accessible name. */
    label: string
    /** Views of one page, chosen through the model. */
    items?: readonly TabsItem[]
    /** Pages of one section, drawn as links in the same look. */
    links?: readonly PageTabLink[]
    /** Draws each item's panel from the slot it names. */
    content?: boolean
  }>(),
  { items: () => [], links: undefined, content: false }
)

const model = defineModel<string | number>()

const root = useTemplateRef<{ readonly $el: HTMLElement }>('root')

// UTabs passes no attributes to its tab list, which needs a name.
watchEffect(() => root.value?.$el.querySelector('[role="tablist"]')?.setAttribute('aria-label', props.label))
</script>

<template>
  <nav v-if="props.links" :aria-label="props.label" class="w-full min-w-0">
    <div class="flex w-full overflow-x-auto border-b border-default p-1">
      <NuxtLink
        v-for="link in props.links"
        :key="link.to"
        :to="link.to"
        :aria-current="link.active ? 'page' : undefined"
        class="relative inline-flex min-w-0 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium text-muted outline-primary/25 transition-colors after:absolute after:inset-x-0 after:-bottom-1 after:h-px after:rounded-full hover:text-default focus-visible:outline-3 aria-[current=page]:text-primary aria-[current=page]:after:bg-primary"
      >
        {{ link.label }}
      </NuxtLink>
    </div>
  </nav>
  <UTabs
    v-else
    ref="root"
    v-model="model"
    :items="[...props.items]"
    :content="props.content"
    variant="link"
    size="md"
    :ui="{ list: 'overflow-x-auto', trigger: 'shrink-0', label: 'overflow-visible text-clip' }"
    class="w-full min-w-0"
  >
    <template v-for="(_, name) in $slots" #[name]="slotProps">
      <slot :name="name" v-bind="slotProps ?? {}" />
    </template>
  </UTabs>
</template>
