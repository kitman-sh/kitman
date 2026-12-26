<template>
  <section class="clip">
    <div class="wrap section halves">
      <div>
        <h2 class="display headline">Ball in mouth?<br />Your turn<BallDot /></h2>
        <div class="browser" aria-hidden="true">
          <div class="tabs">
            <span class="tab open"><img src="/brand/kitman-icon-needs-you.svg" width="24" height="24" alt="" />Inbox</span>
            <span class="tab"><img src="/brand/kitman-icon.svg" width="24" height="24" alt="" />Docs</span>
          </div>
          <div class="bar"><span>kitman.sh/app</span></div>
        </div>
      </div>
      <div class="sizes">
        <img src="/brand/kitman-icon-needs-you.svg" width="176" height="176" alt="The icon with the ball in its mouth" />
        <img src="/brand/kitman-icon.svg" width="96" height="96" alt="The icon at rest" />
        <img src="/brand/kitman-icon.svg" width="56" height="56" alt="" />
        <img src="/favicon.svg" width="32" height="32" alt="" />
        <img src="/favicon.svg" width="16" height="16" alt="" />
      </div>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--mint);
}

.halves {
  row-gap: 44px;
}

.headline {
  font-size: clamp(42px, 5.4vw, 74px);
}

.browser {
  margin-top: 30px;
  padding: 12px 12px 0;
  overflow: hidden;
  border-radius: 26px;
  background: var(--ground);
}

.tabs {
  display: flex;
  gap: 6px;
}

.tab {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  padding-inline: 16px;
  border-radius: 14px 14px 0 0;
  background: var(--mist);
  font-size: 16px;
  font-weight: 600;
}

.tab.open {
  background: var(--white);
}

.open img {
  animation: lift 1s cubic-bezier(0.3, 0, 0.7, 1) infinite alternate;
}

@keyframes lift {
  from {
    transform: translateY(1px);
  }

  to {
    transform: translateY(-3px);
  }
}

.bar {
  padding: 15px 16px;
  background: var(--white);
}

.bar span {
  display: block;
  padding: 9px 16px;
  border-radius: 13px;
  background: var(--grey);
  font: 500 16px/1.6 var(--code);
}

.sizes {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: center;
  gap: 22px;
  padding: 48px 24px;
  border-radius: 32px;
  background: var(--white);
}
</style>
