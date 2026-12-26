<template>
  <!-- A list of links in Markdown, as cards. -->
  <div class="cards"><slot /></div>
</template>

<style scoped>
.cards :deep(ul) {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr));
  gap: 12px;
  padding: 0;
  list-style: none;
}

/* No card is left alone on a row: four go two by two, five go three and two. */
@media (min-width: 900px) {
  .cards :deep(ul:has(> li:nth-child(4):last-child)) {
    grid-template-columns: repeat(2, 1fr);
  }

  .cards :deep(ul:has(> li:nth-child(5):last-child)) {
    grid-template-columns: repeat(6, 1fr);
  }

  .cards :deep(ul:has(> li:nth-child(5):last-child) > li) {
    grid-column: span 2;
  }

  .cards :deep(ul:has(> li:nth-child(5):last-child) > li:nth-child(n + 4)) {
    grid-column: span 3;
  }
}

.cards :deep(li) {
  position: relative;
  padding: 16px 20px 18px;
  border-radius: 20px;
  background: var(--mint);
  font-size: 16.5px;
  line-height: 1.4;
  transition: transform 0.2s var(--bounce);
}

.cards :deep(li:hover) {
  transform: translateY(-3px);
}

.cards :deep(li:nth-child(4n + 2)) {
  background: var(--blush);
}

.cards :deep(li:nth-child(4n + 3)) {
  background: var(--butter);
}

.cards :deep(li:nth-child(4n)) {
  background: var(--grey);
}

.cards :deep(li a) {
  display: block;
  color: var(--ink);
  font-family: var(--display);
  font-size: 21px;
  font-weight: 800;
  text-decoration: none;
}

/* The whole card is the link. */
.cards :deep(li a)::after {
  position: absolute;
  inset: 0;
  border-radius: 20px;
  content: '';
}
</style>
