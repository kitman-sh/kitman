<script setup lang="ts">
import { site } from '#shared/site'
import { wayScript } from '~/composables/useWay'

// Only in the page's file, whose policy names it. Coming from another page, there is nothing to run ahead of.
if (import.meta.server) useHead({ script: [{ key: 'way', innerHTML: wayScript }] })

const search = useTemplateRef('search')

provide('open-search', () => search.value?.open())

const menu = ref(false)

const button = useTemplateRef<HTMLButtonElement>('button')

const close = () => {
  if (!menu.value) return
  menu.value = false
  button.value?.focus()
}

const route = useRoute()

watch(
  () => route.path,
  () => {
    menu.value = false
  }
)

const front = computed(() => route.path.replace(/\/$/u, '') === '/docs')
</script>

<template>
  <div>
    <header class="bar" @keydown.esc="close">
      <NuxtLink to="/" class="home" aria-label="Kitman home"><KitmanWordmark :height="27" /></NuxtLink>
      <NuxtLink to="/docs" class="docs">Docs</NuxtLink>
      <button type="button" class="find" aria-label="Search the docs" @click="search?.open()">
        <SiteIcon name="search" /><span>Search</span><kbd>⌘K</kbd>
      </button>
      <nav aria-label="Main" class="wide">
        <NuxtLink to="/kits">Kits</NuxtLink>
        <NuxtLink to="/changelog">Changelog</NuxtLink>
        <a :href="site.repo" aria-label="Kitman on GitHub"><GithubMark /></a>
      </nav>
      <NuxtLink to="/docs/start/first-fetch" class="button open">Get started</NuxtLink>
      <button ref="button" type="button" class="menu" aria-label="Pages" :aria-expanded="menu" aria-controls="pages" @click="menu = !menu">
        <SiteIcon :name="menu ? 'close' : 'menu'" :size="22" />
      </button>
    </header>
    <div :class="['frame', { front, listing: menu }]">
      <aside id="pages" class="side" @keydown.esc="close">
        <DocsWay />
        <DocsNav />
      </aside>
      <main id="main"><slot /></main>
    </div>
    <SiteFooter />
    <DocsSearch ref="search" />
  </div>
</template>

<style scoped>
.bar {
  display: flex;
  align-items: center;
  gap: 14px;
  height: 76px;
  padding-inline: clamp(16px, 2.4vw, 34px);
  background: var(--mint);
}

.home {
  padding-block: 9px;
  color: var(--ink);
}

.docs {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  margin-top: 3px;
  color: var(--moss);
  font-family: var(--display);
  font-size: 23px;
  font-weight: 700;
  letter-spacing: -0.02em;
  text-decoration: none;
}

.find {
  display: flex;
  flex: 0 1 380px;
  align-items: center;
  gap: 12px;
  min-height: 46px;
  margin-inline: auto;
  padding: 0 9px 0 16px;
  border: 0;
  border-radius: 15px;
  background: rgb(255 255 255 / 55%);
  font-size: 16px;
  font-weight: 500;
}

.find span {
  flex: 1;
  text-align: left;
}

.find kbd {
  padding: 5px 9px;
  border-radius: 9px;
  background: rgb(16 24 43 / 8%);
  font: 600 13px var(--code);
}

.wide {
  display: flex;
  gap: 2px;
}

.wide a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding-inline: 12px;
  color: var(--ink);
  font-size: 16.5px;
  font-weight: 600;
  text-decoration: none;
}

.wide a:hover {
  text-decoration: underline;
  text-decoration-thickness: 3px;
}

.open {
  min-height: 44px;
  padding-inline: 18px;
  font-size: 16.5px;
}

.menu {
  display: none;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border: 0;
  border-radius: 14px;
  background: var(--white);
}

.frame {
  display: flex;
  max-width: 1520px;
  margin-inline: auto;
}

.side {
  position: sticky;
  top: 0;
  display: grid;
  flex: 0 0 262px;
  align-content: start;
  gap: 24px;
  max-height: 100vh;
  padding: 26px 12px 60px 26px;
  overflow-y: auto;
  scrollbar-width: thin;
}

main {
  flex: 1;
  min-width: 0;
}

/* The docs' front page is the whole width. */
.front {
  display: block;
  max-width: none;
}

.front .side {
  display: none;
}

@media (max-width: 900px) {
  .find {
    flex: 0 0 auto;
    margin-right: 0;
    padding-inline: 14px;
  }

  .find span,
  .find kbd,
  .wide,
  .open {
    display: none;
  }

  .menu {
    display: inline-flex;
  }

  .frame {
    display: block;
  }

  .side {
    display: none;
    position: static;
    max-height: none;
    padding: 24px 20px 32px;
    background: var(--white);
  }

  .listing .side {
    display: grid;
  }
}
</style>
