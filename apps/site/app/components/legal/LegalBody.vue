<!-- Headings on the left, what they mean on the right. Each child is a section with an h2. -->
<template>
  <div class="wrap section"><slot /></div>
</template>

<style scoped>
.wrap {
  display: grid;
  gap: clamp(40px, 5vw, 68px);
}

.wrap :deep(section) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.7fr);
  gap: 14px clamp(24px, 5vw, 70px);
}

.wrap :deep(h2) {
  font: 900 clamp(29px, 3.2vw, 42px) / 1 var(--display);
  letter-spacing: -0.035em;
}

.wrap :deep(section > div) {
  display: grid;
  gap: 14px;
  justify-items: start;
  font-size: 20px;
}

.wrap :deep(ul) {
  display: grid;
  gap: 8px;
  padding-left: 1.1em;
}

.wrap :deep(li::marker) {
  color: var(--ball);
}

@media (max-width: 760px) {
  .wrap :deep(section) {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
