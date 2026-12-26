<script setup lang="ts">
import { vibeWords } from '#shared/compare'
</script>

<template>
  <section>
    <div class="wrap section">
      <h2 class="display headline">What’s what<BallDot /></h2>
      <table>
        <thead>
          <tr>
            <th scope="col">Vibe Kanban</th>
            <th scope="col">Kitman</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="{ theirs, source, ours, to } in vibeWords" :key="theirs">
            <td>
              <a :href="source">{{ theirs }}</a>
            </td>
            <td>
              <SiteIcon name="arrow" :size="26" /><NuxtLink :to="to">{{ ours }}</NuxtLink>
            </td>
          </tr>
        </tbody>
      </table>
      <p>Mind <b>Workspace</b>. Theirs is one agent’s checkout. Ours is your whole team’s home.</p>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--mint);
}

table {
  width: 100%;
  margin-top: clamp(24px, 3vw, 40px);
  border-spacing: 0 8px;
  table-layout: fixed;
}

th {
  padding: 0 24px 4px;
  font: 700 16px/1.5 var(--code);
  text-align: left;
}

td {
  padding: 15px 24px;
  font: 800 clamp(20px, 2.5vw, 32px) / 1.2 var(--display);
  letter-spacing: -0.02em;
  overflow-wrap: anywhere;
}

td:first-child {
  border-radius: 20px 0 0 20px;
  background: var(--mist);
}

td:last-child {
  border-radius: 0 20px 20px 0;
  background: var(--white);
}

th:last-child {
  padding-left: 66px;
}

.icon {
  display: inline-block;
  margin-right: 16px;
  vertical-align: -3px;
}

a {
  color: inherit;
  text-decoration-thickness: 2px;
  text-decoration-color: var(--ground);
}

p {
  margin-top: 20px;
  font-size: 20px;
}

@media (max-width: 760px) {
  th,
  td {
    padding-inline: 14px;
  }

  th:last-child {
    padding-left: 14px;
  }

  .icon {
    display: none;
  }
}
</style>
