<script setup lang="ts">
import type { DocsPage } from '#shared/docs'

/** What is on the page. Kitman walks along beside the part you are reading. */
const { headings } = defineProps<{ readonly headings: DocsPage['headings'] }>()

const at = ref(0)

const list = useTemplateRef<HTMLElement>('list')

const top = ref(0)

let waiting = 0

/** The last heading above a third of the window. */
const look = () => {
  cancelAnimationFrame(waiting)
  waiting = requestAnimationFrame(() => {
    const above = headings.filter(({ id }) => {
      const heading = document.getElementById(id)

      return heading !== null && heading.getBoundingClientRect().top < window.innerHeight / 3
    })

    at.value = Math.max(0, above.length - 1)
  })
}

watch(at, index => {
  const link = list.value?.children.item(index)

  if (link instanceof HTMLElement) top.value = link.offsetTop + link.offsetHeight / 2
})

onMounted(() => {
  window.addEventListener('scroll', look, { passive: true })
  const first = list.value?.firstElementChild

  if (first instanceof HTMLElement) top.value = first.offsetTop + first.offsetHeight / 2
  look()
})

onBeforeUnmount(() => {
  cancelAnimationFrame(waiting)
  window.removeEventListener('scroll', look)
})
</script>

<template>
  <nav aria-label="On this page">
    <b>On this page</b>
    <div class="walk" aria-hidden="true" :style="{ transform: `translateY(${top}px)` }">
      <KitmanDog class="wag blink" ground="var(--white)" tip="var(--butter)" />
    </div>
    <ul ref="list" class="quiet-list">
      <li v-for="({ id, text }, index) in headings" :key="id">
        <a :href="`#${id}`" :aria-current="index === at ? 'location' : undefined">{{ text }}</a>
      </li>
    </ul>
  </nav>
</template>

<style scoped>
nav {
  position: sticky;
  top: 24px;
  max-height: calc(100vh - 48px);
  overflow: hidden auto;
}

b {
  display: block;
  padding-left: 58px;
  font-family: var(--display);
  font-size: 17px;
  font-weight: 800;
}

ul {
  position: relative;
  margin-top: 8px;
}

li {
  position: relative;
}

a {
  display: flex;
  align-items: center;
  min-height: 40px;
  padding-block: 4px;
  padding-left: 58px;
  color: var(--ink);
  font-size: 15.5px;
  font-weight: 500;
  line-height: 1.25;
  text-decoration: none;
}

a:hover {
  text-decoration: underline;
}

a[aria-current] {
  font-weight: 700;
}

.walk {
  position: absolute;
  top: 19px;
  left: 0;
  width: 50px;
  transition: transform 0.4s cubic-bezier(0.4, 0, 0.4, 1.3);
}
</style>
