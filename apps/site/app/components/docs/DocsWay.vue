<script setup lang="ts">
import { ways } from '#shared/docs'

/** Web, Terminal or Agent: the guides show the one you use. */
const { way, use } = useWay()
</script>

<template>
  <fieldset :data-way="way">
    <legend>I’m using</legend>
    <div>
      <span class="knob" aria-hidden="true" />
      <button v-for="{ id, text } in ways" :key="id" type="button" :aria-pressed="way === id" @click="use(id)">
        {{ text }}
      </button>
    </div>
  </fieldset>
</template>

<style scoped>
fieldset {
  margin: 0;
  padding: 0;
  border: 0;
}

legend {
  padding: 0 0 8px 12px;
  color: var(--slate);
  font-size: 14.5px;
  font-weight: 600;
}

div {
  position: relative;
  display: flex;
  padding: 5px;
  border-radius: 17px;
  background: var(--grey);
}

.knob {
  position: absolute;
  inset: 5px auto 5px 5px;
  width: calc((100% - 10px) / 3);
  border-radius: 13px;
  background: var(--mint);
  transition: transform 0.32s cubic-bezier(0.3, 1.5, 0.5, 1);
}

[data-way='terminal'] .knob {
  transform: translateX(100%);
}

[data-way='agent'] .knob {
  transform: translateX(200%);
}

button {
  position: relative;
  flex: 1 1 0;
  min-height: 44px;
  padding: 0;
  border: 0;
  border-radius: 13px;
  background: none;
  font-size: 15px;
  font-weight: 700;
}
</style>
