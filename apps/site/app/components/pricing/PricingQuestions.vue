<script setup lang="ts">
import { site } from '#shared/site'
</script>

<template>
  <section class="clip">
    <div class="wrap section two">
      <div>
        <h2 class="display">Sniffing around?</h2>
        <div class="sniff" aria-hidden="true">
          <KitmanDog class="wag blink" ground="var(--white)" tip="var(--butter)" />
        </div>
      </div>
      <div class="questions">
        <PricingQuestion question="Who pays for the models?" open>
          You do, as you do today. Agents use the subscriptions and API keys already on your machine.
        </PricingQuestion>
        <PricingQuestion question="When can you host it for me?">
          Soon. The date and the price aren’t decided. When they are, this page says so first.
        </PricingQuestion>
        <PricingQuestion question="Should I wait for that?">
          No need. It’s the same app on your own server, and
          <NuxtLink to="/docs/run/self-hosting">the guide</NuxtLink> gets you there.
        </PricingQuestion>
        <PricingQuestion question="Does my code leave my machine?">
          Agents work on your machine and talk to the model you picked. Kitman keeps Tasks, evidence and transcripts,
          and those can quote code.
        </PricingQuestion>
        <PricingQuestion question="Is it open source?">
          It’s source-available. Read it, run it, change it, share it. Just don’t offer it as a hosted service that
          competes with Kitman’s. <a :href="`${site.repo}/blob/master/LICENSE.md`">The license</a> is one page.
        </PricingQuestion>
        <PricingQuestion question="Can I run it at work?">
          Yes, for free, and for as many people as you like.
        </PricingQuestion>
      </div>
    </div>
  </section>
</template>

<style scoped>
.two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr));
  gap: 34px clamp(24px, 5vw, 80px);
  align-items: start;
}

h2 {
  font-size: clamp(44px, 6.2vw, 84px);
}

.sniff {
  width: clamp(200px, 21vw, 300px);
  margin-top: 40px;
  transform-origin: 50% 100%;
  animation: sniff 3.4s ease-in-out infinite;
}

@keyframes sniff {
  0%,
  58%,
  100% {
    transform: none;
  }

  66%,
  82% {
    transform: rotate(7deg) translateX(8px);
  }

  74%,
  90% {
    transform: rotate(5deg) translateX(15px);
  }
}

.questions {
  border-bottom: 3px solid var(--ink);
}
</style>
