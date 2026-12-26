<script setup lang="ts">
import { site } from '#shared/site'
import listed from '../../../content/kits.json'

const fields = ['mint', 'blush', 'grey'] as const

// `kits.test.ts` holds the list to its schema, so the browser doesn't have to.
const kits = listed.map((kit, index) => ({
  ...kit,
  field: fields[index % fields.length],
  tag: kit.included === true ? 'Comes with Kitman' : `By ${kit.by}`,
  command: kit.included === true ? `kitman kit show ${kit.name}` : `kitman kit add ${kit.name}`
}))

const list = `${site.repo}/blob/master/apps/site/content/kits.json`
</script>

<template>
  <section class="clip">
    <div class="wrap section">
      <h2 class="display headline">On the shelf<BallDot /></h2>
      <ul class="quiet-list">
        <li v-for="kit in kits" :key="kit.name" :class="kit.field">
          <span class="tag">{{ kit.tag }}</span>
          <h3 class="display"><a :href="kit.source">{{ kit.title }}</a><BallDot /></h3>
          <p>{{ kit.says }}</p>
          <KitsCommand :text="kit.command" />
        </li>
        <li class="butter">
          <span class="tag">By you</span>
          <h3 class="display"><NuxtLink to="/docs/teach/publish">Yours</NuxtLink><BallDot /></h3>
          <p>Publish it on npm. Then add it to <a :href="list">this list</a> in a pull request.</p>
          <KitsCommand text="kitman init --kit acme-kit" />
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr));
  gap: 16px;
  margin-top: clamp(30px, 4vw, 48px);
}

li {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 28px;
  border-radius: 30px;
  transition: transform 0.25s var(--bounce);
}

li:hover {
  transform: translateY(-7px) rotate(-0.5deg);
}

.mint {
  background: var(--mint);
}

.blush {
  background: var(--blush);
}

.grey {
  background: var(--grey);
}

.butter {
  background: var(--butter);
}

.tag {
  align-self: flex-start;
  padding: 6px 13px;
  border-radius: 99px;
  background: rgb(255 255 255 / 70%);
  font-size: 15px;
  font-weight: 700;
}

h3 {
  margin-top: 46px;
  font-size: 42px;
  line-height: 0.95;
  letter-spacing: -0.038em;
  text-wrap: balance;
}

h3 a {
  color: inherit;
  text-decoration: none;
}

h3 a:hover {
  text-decoration: underline;
  text-decoration-thickness: 4px;
}

p {
  margin: 14px 0 24px;
  font-size: 18.5px;
  font-weight: 500;
  line-height: 1.4;
  text-wrap: pretty;
}

p a {
  color: inherit;
}
</style>
