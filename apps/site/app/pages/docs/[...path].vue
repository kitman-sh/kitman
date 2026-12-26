<script setup lang="ts">
import { docsGroupOf, docsOrder, type DocsPage } from '#shared/docs'
import { site } from '#shared/site'

definePageMeta({ layout: 'docs' })

const route = useRoute()

const path = [route.params.path ?? []].flat().filter(part => part !== '').join('/')

const { data: page } = await useAsyncData(`docs:${path}`, () => $fetch<DocsPage>(`/_docs/${path}`))

if (page.value === undefined) throw createError({ statusCode: 404, statusMessage: 'No such page', fatal: true })

const guide = page.value

const group = docsGroupOf(path)

const here = docsOrder.findIndex(other => other.path === path)

const back = here > 0 ? docsOrder[here - 1] : undefined

const next = here >= 0 ? docsOrder[here + 1] : { path: 'loops', text: 'All Loops' }

const markdown = `/docs/${path}.md`

usePage({ title: `${guide.title} · Kitman`, description: guide.description, markdown })

const asMarkdown = async () => new Blob([await $fetch<string>(markdown, { responseType: 'text' })], { type: 'text/plain' })

const copied = ref(false)

const copyPage = async () => {
  try {
    // Safari copies only what a press asks for at once, so it gets the promise of the text.
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': asMarkdown() })])
  } catch {
    // The label stays, so nobody thinks it worked.
    return
  }

  copied.value = true
  setTimeout(() => {
    copied.value = false
  }, 1600)
}
</script>

<template>
  <div class="page">
    <article>
      <DocsHero :page="guide" :color="group?.color ?? 'mint'" />
      <div class="text">
        <DocsWay class="phone" />
        <DocsBody :page="guide" />
        <nav class="ends" aria-label="Previous and next">
          <NuxtLink v-if="back" :to="`/docs/${back.path}`">
            <SiteIcon name="back" :size="22" /><span>Back<b>{{ back.text }}</b></span>
          </NuxtLink>
          <NuxtLink v-if="next" :to="`/docs/${next.path}`" class="next">
            <span>Next<b>{{ next.text }}</b></span><SiteIcon name="chevron" :size="22" />
          </NuxtLink>
        </nav>
        <div class="tools">
          <a :href="`${site.repo}/edit/master/${guide.file}`"><SiteIcon name="edit" :weight="2.2" />Fix this page on GitHub</a>
          <button type="button" @click="copyPage">
            <SiteIcon name="copy" :weight="2.2" /><span aria-live="polite">{{ copied ? 'Copied' : 'Copy for an agent' }}</span>
          </button>
        </div>
      </div>
    </article>
    <DocsContents v-if="guide.headings.length > 1" :headings="guide.headings" class="contents" />
  </div>
</template>

<style scoped>
.page {
  display: flex;
  gap: 40px;
  padding: 30px 26px 80px 12px;
}

article {
  flex: 1;
  min-width: 0;
}

.text {
  max-width: 780px;
  margin: 46px auto 0;
}

.phone {
  display: none;
  margin-bottom: 30px;
}

.contents {
  flex: 0 0 214px;
  align-self: flex-start;
}

.ends {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 56px;
}

.ends a {
  display: flex;
  flex: 1 1 220px;
  align-items: center;
  gap: 12px;
  min-height: 82px;
  padding: 14px 20px;
  border-radius: 20px;
  background: var(--grey);
  color: var(--ink);
  font-size: 15px;
  line-height: 1.3;
  text-decoration: none;
  transition: transform 0.2s var(--bounce);
}

.ends a:hover {
  transform: translateY(-3px);
}

.ends b {
  display: block;
  font-family: var(--display);
  font-size: 21px;
  font-weight: 800;
}

.ends .next {
  justify-content: flex-end;
  background: var(--butter);
  text-align: right;
}

.tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 20px;
  margin-top: 22px;
}

.tools a,
.tools button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  color: var(--ink);
  font-size: 16px;
  font-weight: 600;
}

.tools button {
  padding-inline: 14px;
  border: 0;
  border-radius: 12px;
  background: var(--grey);
}

@media (max-width: 1180px) {
  .contents {
    display: none;
  }
}

@media (max-width: 900px) {
  .page {
    padding: 16px 16px 60px;
  }

  /* Only where a step is shown in more than one way. */
  .text:has(.way) .phone {
    display: block;
  }
}
</style>
