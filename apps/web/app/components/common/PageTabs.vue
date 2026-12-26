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
    <div class="kitman-tabs">
      <NuxtLink
        v-for="link in props.links"
        :key="link.to"
        :to="link.to"
        :aria-current="link.active ? 'page' : undefined"
        class="kitman-tab"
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
    :ui="{ list: 'kitman-tabs border-0', indicator: 'hidden', trigger: 'kitman-tab shrink-0', label: 'overflow-visible text-clip' }"
    class="w-full min-w-0"
  >
    <template v-for="(_, name) in $slots" #[name]="slotProps">
      <slot :name="name" v-bind="slotProps ?? {}" />
    </template>
  </UTabs>
</template>
