<script setup lang="ts">
import { legal, versionsOf } from '#shared/legal'
import { site } from '#shared/site'

usePage({
  title: 'Terms',
  description: 'The terms of the Kitman we host: your work, your agents, what we promise and what we don’t. In plain words.'
})
</script>

<template>
  <div>
    <LegalTop
      title="House rules"
      says="The terms of the Kitman we host. In plain words."
      :status="`In force since ${legal.since}.`"
    >
      <KitmanDog class="dog wag blink" ball="var(--ball)" />
    </LegalTop>
    <LegalBody>
      <section>
        <h2>You and us</h2>
        <div>
          <p>
            Kitman is run by {{ legal.name }}, a sole proprietor in Denmark, company number (CVR)
            {{ legal.cvr }}. That’s “we”. Write to <a :href="`mailto:${legal.email}`">{{ legal.email }}</a>, in English or Danish.
          </p>
          <p>
            These terms are for the Kitman we host. It opens soon, and you agree to them when you make an account there.
            Run Kitman yourself, and <a :href="`${site.repo}/blob/master/LICENSE.md`">its licence</a> applies instead.
          </p>
        </div>
      </section>
      <section>
        <h2>Your account</h2>
        <div>
          <p>
            You’re 18 or older. If you sign up for a company, you may do so for it. Keep your sign-in safe, only invite
            people you trust with the Workspace, and tell us if somebody else got in.
          </p>
        </div>
      </section>
      <section>
        <h2>Your work is yours</h2>
        <div>
          <p>
            Your code, your Tasks and what your agents make stay yours. We may store, copy and show them, but only to run
            Kitman for you. We don’t sell them, and we don’t train models on them.
          </p>
          <p>Only connect code and data you may use.</p>
        </div>
      </section>
      <section>
        <h2>So are your agents</h2>
        <div>
          <p>
            They act for you, on your machines and with your logins. They get things wrong. Read what they bring back
            before you merge it or run it. If your Team lets them merge or deploy on their own, that’s your call too.
          </p>
          <p>Your model provider and your git host have terms of their own. Keep to those.</p>
        </div>
      </section>
      <section>
        <h2>Play nice</h2>
        <div>
          <ul>
            <li>Nothing illegal, and nothing that breaks other people’s rights.</li>
            <li>No malware, spam or phishing.</li>
            <li>Leave other people’s data alone.</li>
            <li>Don’t attack the service, slow it down or get around its limits.</li>
            <li>Don’t sell it on as your own.</li>
          </ul>
          <p>Found a security hole? <NuxtLink to="/security">Tell us in private</NuxtLink>.</p>
          <p>
            Seen something illegal in Kitman? Write to us, whoever you are, and say where it is and why. We look at it and
            tell you what we decided.
          </p>
        </div>
      </section>
      <section>
        <h2>It starts as a beta</h2>
        <div>
          <p>
            It changes often, and sometimes it breaks. We try to keep it running, but we can’t promise that it always is.
            Keep your own copy of what matters.
          </p>
          <p>
            You pay nothing without saying yes to a price first. If something you use starts to cost money, you hear it
            at least 30 days before.
          </p>
        </div>
      </section>
      <section>
        <h2>Leaving</h2>
        <div>
          <p>Stop whenever you like. An owner can delete the Workspace in Settings.</p>
          <p>
            We can pause or close an account that breaks these rules, puts others at risk, or that the law tells us to
            close. We say why, and we warn you first if we can. Think we got it wrong? Answer, and a person looks again.
          </p>
          <p>If we stop hosting Kitman, you hear it at least 30 days before, so you can get your things out.</p>
        </div>
      </section>
      <section>
        <h2>Our name, your ideas</h2>
        <div>
          <p>
            The name, the logo and the dog are ours. <NuxtLink to="/brand">The brand page</NuxtLink> says how to use them.
            Send us an idea, and we may use it without owing you anything.
          </p>
        </div>
      </section>
      <section id="data">
        <h2>Data about others</h2>
        <div>
          <p>
            If you put personal data about others in a Workspace, you decide why and how. You’re its controller, we’re
            your processor, and this is our agreement under GDPR Article 28.
          </p>
          <ul>
            <li>
              It’s about running Kitman for you, for as long as you have a Workspace. It can be names, contact details, and
              whatever you, your colleagues and your agents write or upload about colleagues, customers and others.
            </li>
            <li>We only handle it as you tell us to: with these terms, and with what you do in Kitman.</li>
            <li>If we think something you ask of us breaks the law, we say so.</li>
            <li>Whoever can see it on our side has to keep it to themselves.</li>
            <li>We protect it as <NuxtLink to="/privacy">the privacy page</NuxtLink> says.</li>
            <li>
              You agree to the kinds of companies that page lists. We bind them to the same duties and answer for them. You
              hear about a new one at least 30 days before, and can say no by leaving.
            </li>
            <li>
              We help you answer people who use their rights, and with what the law asks of you about security and risk.
            </li>
            <li>If it leaks, we tell you as soon as we know.</li>
            <li>When you leave, we delete it, or give it back first if you want it. The backups follow within 30 days.</li>
            <li>Ask, and we show you what you need to check all this. You can also have somebody look for you.</li>
          </ul>
        </div>
      </section>
      <section>
        <h2>If it goes wrong</h2>
        <div>
          <p>
            You get Kitman as it is, without a warranty. We don’t pay for what follows from a fault: lost profit, lost
            time, lost data, or what an agent did.
          </p>
          <p>
            If we do owe you something, it’s no more than what you paid us in the last 12 months, or DKK 1,000 if that’s
            more.
          </p>
          <p>
            None of this counts where the law doesn’t let us say so, such as when we did it on purpose or were grossly
            careless. Nor does it take away rights you have as a consumer.
          </p>
        </div>
      </section>
      <section>
        <h2>The law</h2>
        <div>
          <p>
            Danish law applies, and Danish courts decide. If you’re a consumer, you keep the protection of the law where
            you live, and you can go to court there.
          </p>
          <p>
            Consumers can also complain to
            <a href="https://naevneneshus.dk">Mæglingsteamet for Forbrugerklager</a>, Toldboden 2, 8800 Viborg, Denmark.
          </p>
        </div>
      </section>
      <section>
        <h2>If this changes</h2>
        <div>
          <p>
            You hear it at least 30 days before if it matters to you. Go on using Kitman after that, and you agree.
            <a :href="versionsOf('terms')">Every version</a> is on GitHub.
          </p>
          <p>
            If a company takes over Kitman, it takes over these terms, and you hear about it first. If one part of them
            doesn’t hold, the rest still does.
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
