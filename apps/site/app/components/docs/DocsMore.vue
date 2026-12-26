<template>
  <!-- What few readers need, closed until they ask. -->
  <details>
    <summary>Show them all</summary>
    <slot />
  </details>
</template>

<style scoped>
summary {
  width: fit-content;
  min-height: 44px;
  padding: 9px 18px;
  border-radius: 14px;
  background: var(--grey);
  font-weight: 600;
  cursor: pointer;
}

summary:hover {
  background: var(--mint);
}

details[open] summary {
  margin-bottom: 14px;
}
</style>
