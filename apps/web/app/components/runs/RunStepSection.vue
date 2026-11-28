<script setup lang="ts">
defineProps<{ readonly id: string; readonly title: string; readonly aside?: string; readonly open: boolean }>()

const emit = defineEmits<{ toggle: [] }>()
</script>

<template>
  <section class="kitman-step-section">
    <h3>
      <button type="button" class="kitman-step-section-toggle" :aria-expanded="open" :aria-controls="id" @click="emit('toggle')">
        <span>{{ title }}</span>
        <span v-if="aside" class="kitman-step-section-aside">{{ aside }}</span>
        <UIcon name="i-lucide-chevron-right" class="kitman-step-section-chevron" />
      </button>
    </h3>
    <div v-show="open" :id="id" class="kitman-step-section-body"><slot /></div>
  </section>
</template>
