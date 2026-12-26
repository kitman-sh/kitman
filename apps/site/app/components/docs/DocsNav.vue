<script setup lang="ts">
import { docsGroups } from '#shared/docs'
</script>

<template>
  <nav aria-label="Docs">
    <section v-for="group in docsGroups" :key="group.title">
      <h2>{{ group.title }}</h2>
      <ul class="quiet-list">
        <li v-for="page in group.pages" :key="page.path">
          <NuxtLink :to="`/docs/${page.path}`">{{ page.text }}</NuxtLink>
        </li>
      </ul>
    </section>
  </nav>
</template>

<style scoped>
nav {
  display: grid;
  gap: 20px;
}

h2 {
  padding: 0 12px 5px;
  font-family: var(--display);
  font-size: 18px;
  font-weight: 800;
  letter-spacing: -0.01em;
}

a {
  display: flex;
  align-items: center;
  min-height: 40px;
  padding-inline: 12px;
  border-radius: 12px;
  color: var(--ink);
  font-size: 16px;
  font-weight: 500;
  text-decoration: none;
  transition: background 0.15s;
}

a:hover {
  background: var(--grey);
}

a[aria-current='page'] {
  background: var(--mint);
  font-weight: 700;
}
</style>
