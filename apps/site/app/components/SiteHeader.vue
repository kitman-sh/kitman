<script setup lang="ts">
import { site } from '#shared/site'

const links = [
  { text: 'Docs', to: '/docs' },
  { text: 'Kits', to: '/kits' },
  { text: 'Changelog', to: '/changelog' },
  { text: 'Pricing', to: '/pricing' }
] as const

const open = ref(false)

const button = useTemplateRef<HTMLButtonElement>('button')

const close = () => {
  if (!open.value) return
  open.value = false
  button.value?.focus()
}

const route = useRoute()

watch(
  () => route.path,
  () => {
    open.value = false
  }
)
</script>

<template>
  <header class="top" @keydown.esc="close">
    <NuxtLink to="/" class="home" aria-label="Kitman home"><KitmanWordmark :height="34" /></NuxtLink>
    <nav aria-label="Main" class="wide">
      <NuxtLink v-for="link in links" :key="link.to" :to="link.to" class="link">{{ link.text }}</NuxtLink>
      <a :href="site.repo" class="link" aria-label="Kitman on GitHub"><GithubMark /></a>
    </nav>
    <NuxtLink to="/docs/start/first-fetch" class="button open">Get started</NuxtLink>
    <button ref="button" type="button" class="menu" aria-label="Menu" :aria-expanded="open" aria-controls="menu" @click="open = !open">
      <SiteIcon :name="open ? 'close' : 'menu'" :size="24" />
    </button>
    <nav v-show="open" id="menu" aria-label="Menu" class="sheet">
      <NuxtLink v-for="link in links" :key="link.to" :to="link.to">{{ link.text }}</NuxtLink>
      <a :href="site.repo">GitHub</a>
    </nav>
    <span id="main" tabindex="-1" />
  </header>
</template>

<style scoped>
.top {
  position: relative;
  z-index: 5;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px clamp(12px, 2vw, 30px);
  padding-block: 26px;
}

.home {
  margin-right: auto;
  padding-block: 6px;
  color: var(--ink);
}

.wide {
  display: flex;
  gap: 6px;
}

.link {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding-inline: 12px;
  color: var(--ink);
  font-size: 17px;
  font-weight: 600;
  text-decoration: none;
}

.link:hover,
.link[aria-current='page'] {
  text-decoration: underline;
  text-decoration-thickness: 3px;
}

.open {
  min-height: 46px;
  padding-inline: 20px;
  font-size: 17px;
}

.menu {
  display: none;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 46px;
  border: 0;
  border-radius: 14px;
  background: var(--white);
}

.sheet {
  display: none;
  flex-direction: column;
  width: 100%;
  padding: 8px 20px;
  border-radius: 18px;
  background: var(--white);
}

.sheet a {
  display: flex;
  align-items: center;
  min-height: 48px;
  color: var(--ink);
  font-family: var(--display);
  font-size: 20px;
  font-weight: 700;
  text-decoration: none;
}

@media (max-width: 820px) {
  .wide {
    display: none;
  }

  .menu,
  .sheet {
    display: flex;
  }
}

@media (max-width: 380px) {
  .top {
    column-gap: 8px;
  }

  .home :deep(.wordmark) {
    width: auto;
    height: 26px;
  }

  .open {
    padding-inline: 13px;
    font-size: 16px;
  }
}
</style>
