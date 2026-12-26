<template>
  <div class="table" tabindex="0" role="region" aria-label="Table">
    <table>
      <slot />
    </table>
  </div>
</template>

<style scoped>
.table {
  overflow-x: auto;
  border-radius: 18px;
  box-shadow: inset 0 0 0 2px var(--line);
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 16px;
  line-height: 1.45;
}

:deep(th) {
  padding: 13px 18px;
  background: var(--ink);
  color: var(--white);
  font-family: var(--display);
  font-weight: 700;
  text-align: left;
}

:deep(td) {
  padding: 12px 18px;
  border-top: 2px solid var(--line);
  vertical-align: top;
}

:deep(td:first-child code) {
  white-space: nowrap;
}

/* A column is never squeezed below its longest name: the table scrolls instead. */
:deep(td code) {
  overflow-wrap: break-word;
}
</style>
