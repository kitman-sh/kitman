<script setup lang="ts">
const { language = '', filename = '' } = defineProps<{ readonly language?: string; readonly filename?: string }>()

const languages = new Map([
  ['ts', 'TypeScript'],
  ['js', 'JavaScript'],
  ['json', 'JSON'],
  ['yaml', 'YAML'],
  ['toml', 'TOML']
])

/** The bar over a file. A command goes without. */
const name = computed(() => filename || languages.get(language))

const code = useTemplateRef<HTMLElement>('code')

const text = () => code.value?.textContent.trimEnd() ?? ''
</script>

<template>
  <div class="code on-ink" :data-language="language">
    <div v-if="name" class="name">
      <p>{{ name }}</p>
      <CopyButton :text="text" what="the code" />
    </div>
    <div class="row">
      <pre ref="code" tabindex="0"><slot /></pre>
      <CopyButton v-if="!name" :text="text" what="the code" />
    </div>
  </div>
</template>

<style scoped>
.code {
  overflow: hidden;
  border-radius: 18px;
  background: var(--ink);
  color: var(--white);
}

.name {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 10px 6px 20px;
  background: var(--night);
  font: 600 14px/1.6 var(--code);
}

.name p {
  min-width: 0;
  overflow-wrap: anywhere;
}

.row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 10px 10px 20px;
}

pre {
  flex: 1;
  min-width: 0;
  padding-block: 10px;
  overflow-x: auto;
  font: 500 15px/1.65 var(--code);
}

pre :deep(code) {
  padding: 0;
  background: none;
  font: inherit;
}

/* One command gets a prompt. */
[data-language='sh'] pre :deep(.line:only-child)::before {
  color: var(--mint);
  content: '$ ';
}
</style>
