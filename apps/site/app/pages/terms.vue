<script setup lang="ts">
import { legal, runBy, status } from '#shared/legal'
import { site } from '#shared/site'

usePage({
  title: 'Terms',
  description: 'The terms of the hosted Kitman while it’s in beta. Short, and in plain words.'
})

const { email, law } = legal

const who = runBy(legal)
</script>

<template>
  <div>
    <LegalTop
      title="House rules"
      says="For the hosted Kitman, while it’s in beta. Use it, and you agree to these."
      :status="status(legal)"
    >
      <KitmanDog class="dog wag blink" ball="var(--ball)" />
    </LegalTop>
    <LegalBody>
      <section>
        <h2>It’s a beta</h2>
        <div>
          <p>It’s free. It changes often, and sometimes it breaks. Keep your own copy of what matters.</p>
        </div>
      </section>
      <section>
        <h2>Your work is yours</h2>
        <div>
          <p>Your code, your Tasks and what your agents make stay yours. We use them to run Kitman for you.</p>
        </div>
      </section>
      <section>
        <h2>So are your agents</h2>
        <div>
          <p>
            They work on your machines, with your logins. Read what they bring back before you merge it. If your Team
            turns on full auto, that’s your call too.
          </p>
          <p>Your model provider and your git host have terms of their own. Keep to those.</p>
        </div>
      </section>
      <section>
        <h2>Your account</h2>
        <div>
          <p>Keep your sign-in safe. Only invite people you trust with the Workspace. Only connect code you may use.</p>
        </div>
      </section>
      <section>
        <h2>Play nice</h2>
        <div>
          <ul>
            <li>Nothing illegal.</li>
            <li>Leave other people’s data alone.</li>
            <li>Don’t attack the service or slow it down.</li>
          </ul>
          <p>
            Found a security hole? <NuxtLink to="/security">Tell us in private</NuxtLink>. We can close an account that
            breaks these rules.
          </p>
        </div>
      </section>
      <section>
        <h2>The code</h2>
        <div>
          <p>
            Kitman’s source is under <a :href="`${site.repo}/blob/master/LICENSE.md`">its own licence</a>. These terms
            are only about the service we host.
          </p>
        </div>
      </section>
      <section>
        <h2>Leaving</h2>
        <div>
          <p>Stop whenever you like. An owner can delete the Workspace in Settings.</p>
          <p>If we ever stop, or change these terms, we’ll say so on this page first.</p>
        </div>
      </section>
      <section>
        <h2>No promises</h2>
        <div>
          <p>
            You get Kitman as it is, without a warranty. As far as the law allows, we aren’t liable for what goes wrong
            when you use it.
          </p>
          <p v-if="law">These terms follow the law of {{ law }}.</p>
        </div>
      </section>
      <section v-if="who || email">
        <h2>Who we are</h2>
        <div>
          <p>
            {{ who }} <template v-if="email">Write to <a :href="`mailto:${email}`">{{ email }}</a>.</template>
          </p>
        </div>
      </section>
    </LegalBody>
  </div>
</template>

<style scoped>
.dog {
  width: clamp(200px, 27vw, 350px);
  margin-bottom: -5px;
}
</style>
