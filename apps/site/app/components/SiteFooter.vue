<script setup lang="ts">
import { site } from '#shared/site'

const columns = [
  {
    title: 'Product',
    links: [
      { text: 'Kits', to: '/kits' },
      { text: 'Pricing', to: '/pricing' },
      { text: 'Changelog', to: '/changelog' },
      { text: 'Self-hosting', to: '/docs/run/self-hosting' }
    ]
  },
  {
    title: 'Learn',
    links: [
      { text: 'Docs', to: '/docs' },
      { text: 'First fetch', to: '/docs/start/first-fetch' },
      { text: 'Loops', to: '/docs/loops' },
      { text: 'The film', to: '/film' }
    ]
  },
  {
    title: 'Compare',
    links: [
      { text: 'Vibe Kanban', to: '/compare/vibe-kanban' },
      { text: 'Conductor', to: '/compare/conductor' }
    ]
  },
  {
    title: 'More',
    links: [
      { text: 'GitHub', href: site.repo },
      { text: 'Brand', to: '/brand' },
      { text: 'Security', to: '/security' },
      { text: 'Privacy', to: '/privacy' },
      { text: 'Terms', to: '/terms' }
    ]
  }
] as const
</script>

<template>
  <footer class="foot on-ink">
    <div class="wrap">
      <div class="columns">
        <div class="brand">
          <KitmanWordmark :height="46" />
          <p>People decide. Agents do the rest.</p>
        </div>
        <nav v-for="column in columns" :key="column.title" class="column" :aria-label="column.title">
          <h2>{{ column.title }}</h2>
          <template v-for="link in column.links" :key="link.text">
            <NuxtLink v-if="'to' in link" :to="link.to">{{ link.text }}</NuxtLink>
            <a v-else :href="link.href">{{ link.text }}</a>
          </template>
        </nav>
      </div>
      <p class="small">© 2026 Kitman. Source-available.</p>
    </div>
  </footer>
</template>

<style scoped>
.foot {
  background: var(--ink);
  color: var(--white);
}

.wrap {
  padding-block: 64px 40px;
}

.columns {
  display: flex;
  flex-wrap: wrap;
  gap: 34px 22px;
}

.brand {
  flex: 2 1 260px;
}

.brand p {
  max-width: 17em;
  margin-top: 20px;
  color: #c9d2df;
  font-size: 17px;
}

.column {
  display: flex;
  flex: 1 1 96px;
  flex-direction: column;
}

.column h2 {
  margin-bottom: 6px;
  color: var(--mint);
  font-family: var(--display);
  font-size: 18px;
  font-weight: 800;
}

.column a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  color: var(--white);
  font-size: 17px;
  font-weight: 500;
  text-decoration: none;
}

.column a:hover {
  text-decoration: underline;
  text-decoration-thickness: 3px;
}

.small {
  margin-top: 44px;
  color: #a9b4c6;
  font-size: 15px;
}

.foot:hover :deep(.wordmark-ball) {
  animation: bob 0.7s cubic-bezier(0.3, 0, 0.7, 1) infinite alternate;
}

@keyframes bob {
  to {
    transform: translateY(-14px);
  }
}
</style>
