<script setup lang="ts">
import type { Row } from '#shared/compare'

const { other, rows } = defineProps<{ readonly other: string; readonly rows: readonly Row[] }>()
</script>

<template>
  <section>
    <div class="wrap section">
      <h2 class="display headline">Side by side<BallDot /></h2>
      <table>
        <thead>
          <tr>
            <td />
            <th scope="col"><KitmanWordmark :height="30" /></th>
            <th scope="col">{{ other }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.topic">
            <th scope="row">{{ row.topic }}</th>
            <td class="ours">
              <span class="who" aria-hidden="true">Kitman</span>
              <NuxtLink :to="row.kitman.to">{{ row.kitman.text }}</NuxtLink>
            </td>
            <td>
              <span class="who" aria-hidden="true">{{ other }}</span>
              <template v-for="{ text, source, from } in row.other" :key="text">
                {{ text }} <a :href="source">{{ from }}</a>{{ ' ' }}
              </template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--grey);
}

table {
  width: 100%;
  margin-top: clamp(30px, 4vw, 52px);
  border-spacing: 0 10px;
  table-layout: fixed;
}

th,
td {
  padding: 20px 24px;
  text-align: left;
  vertical-align: top;
}

thead th {
  padding-block: 0 8px;
  font: 800 27px/1.2 var(--display);
  letter-spacing: -0.02em;
  vertical-align: bottom;
}

tbody th {
  width: 24%;
  border-radius: 22px 0 0 22px;
  background: var(--white);
  font: 800 21px/1.4 var(--display);
}

tbody td {
  background: var(--white);
  font-weight: 500;
}

tbody td:last-child {
  border-radius: 0 22px 22px 0;
}

thead td {
  width: 24%;
}

tbody .ours {
  background: var(--mint);
}

.ours a {
  color: inherit;
  text-decoration: none;
}

.ours a:hover {
  text-decoration: underline;
}

td > a:not(.ours a) {
  font-size: 16px;
  white-space: nowrap;
}

.who {
  display: none;
}

@media (max-width: 760px) {
  table,
  tbody,
  tr,
  tbody th,
  tbody td {
    display: block;
    width: 100%;
  }

  thead {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  tr {
    margin-bottom: 14px;
    overflow: hidden;
    border-radius: 24px;
  }

  tbody th,
  tbody td,
  tbody td:last-child {
    border-radius: 0;
  }

  tbody th,
  tbody td {
    padding: 16px 20px;
  }

  .who {
    display: block;
    font: 700 14px/1.6 var(--code);
  }
}
</style>
