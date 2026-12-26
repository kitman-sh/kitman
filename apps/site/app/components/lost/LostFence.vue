<template>
  <svg aria-hidden="true">
    <defs>
      <pattern id="pickets" width="60" height="170" patternUnits="userSpaceOnUse">
        <path d="M0 52h60v22H0zM0 118h60v22H0z" fill="var(--butter-ground)" />
        <path d="M8 170V26L30 4l22 22v144z" fill="var(--butter)" />
      </pattern>
    </defs>
    <rect width="100%" height="170" fill="url(#pickets)" />
  </svg>
</template>

<style scoped>
svg {
  position: absolute;
  bottom: 92px;
  left: 0;
  width: 100%;
  height: 170px;
}
</style>
