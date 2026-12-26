<script setup lang="ts">
/** The kennel we're still building: half its roof has paint. */
const roof = useId()
</script>

<template>
  <KitmanKennel sign="soon" body="var(--grey)" roof="var(--line)">
    <template #roof>
      <clipPath :id="roof">
        <path d="M108.7 5.6a10 10 0 0 1 12.6 0l101 82a9 9 0 0 1-5.7 16H13.4a9 9 0 0 1-5.7-16z" />
      </clipPath>
      <g :clip-path="`url(#${roof})`">
        <path fill="var(--mint)" d="M0 0h128c-9 9 9 14 1 25s13 12 6 24 9 14 2 26 5 15-4 29H0z" />
      </g>
    </template>
    <path class="ladder" d="M163 203 184 74M191 203l21-129M167 178h28M171 153h28M175 128h28M179 103h28" />
    <path fill="var(--mint)" d="M46 103h13v14a6.5 6.5 0 0 1-13 0z" />
    <g class="pot">
      <path class="handle" d="M8 176a17 17 0 0 1 34 0" />
      <path fill="var(--slate)" d="M5 176h40l-3 24a5 5 0 0 1-5 4H13a5 5 0 0 1-5-4z" />
      <path fill="var(--mint)" d="M3 172h44a3 3 0 0 1 0 8H35v7a4 4 0 0 1-8 0v-7H3a3 3 0 0 1 0-8z" />
    </g>
  </KitmanKennel>
</template>

<style scoped>
.ladder {
  fill: none;
  stroke: var(--gold);
  stroke-linecap: round;
  stroke-width: 6;
}

.handle {
  fill: none;
  stroke: var(--slate);
  stroke-width: 4;
}
</style>
