<script setup lang="ts">
interface Side {
  readonly title: string
  readonly items: readonly { readonly what: string; readonly says: string }[]
}

const { left, right } = defineProps<{ readonly left: Side; readonly right: Side }>()
</script>

<template>
  <section>
    <div class="wrap section">
      <div v-for="(side, at) in [left, right]" :key="side.title" class="side" :class="at === 0 ? 'ink' : 'butter'">
        <h2 class="display">{{ side.title }}<BallDot /></h2>
        <dl>
          <div v-for="{ what, says } in side.items" :key="what">
            <dt>{{ what }}</dt>
            <dd>{{ says }}</dd>
          </div>
        </dl>
      </div>
    </div>
  </section>
</template>

<style scoped>
.wrap {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr));
  gap: 18px;
  padding-bottom: 0;
}

.side {
  padding: clamp(28px, 4vw, 52px);
  border-radius: clamp(28px, 3vw, 40px);
}

.ink {
  background: var(--ink);
  color: var(--white);
}

.butter {
  background: var(--butter);
}

h2 {
  font-size: clamp(38px, 4.4vw, 60px);
}

dl {
  display: grid;
  gap: 22px;
  margin: clamp(24px, 3vw, 36px) 0 0;
}

dt {
  font: 800 23px/1.25 var(--display);
  letter-spacing: -0.02em;
}

.ink dt {
  color: var(--mint);
}

dd {
  margin: 4px 0 0;
}
</style>
