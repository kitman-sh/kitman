<script setup lang="ts">
import { site } from '#shared/site'

usePage({
  title: 'Security',
  description: 'What an agent can reach, what leaves your machine, how Secrets are kept, and how to report a problem.'
})

const home = {
  title: 'Stays home',
  items: [
    { what: 'Your checkouts', says: 'Agents work on your machine. So do your checks.' },
    { what: 'Your keys', says: 'Agents can’t read SSH keys, GPG keys or browser profiles.' },
    { what: 'Your agent’s login', says: 'Kitman never copies, swaps or renews a Claude subscription login.' },
    { what: 'The rest of your home directory', says: 'Hidden from agents, apart from the tools on its path.' }
  ]
} as const

const out = {
  title: 'Goes out',
  items: [
    { what: 'To your git host', says: 'The branches and pull requests Kitman makes.' },
    { what: 'To your model provider', says: 'What the agent reads and writes. You chose the agent and the login.' },
    {
      what: 'To Kitman',
      says: 'What the agent said and did, with the files it read or changed. That can hold source code. Results, logs and screenshots too, and a copy of the session to resume from.'
    }
  ]
} as const
</script>

<template>
  <div>
    <LegalTop
      title="Kept on a short leash"
      says="Agents work on your machine, in a sandbox. Here’s what gets out, and what doesn’t."
    >
      <KitmanKennel class="kennel">
        <circle cx="103" cy="164" r="6.5" fill="var(--white)" />
        <circle cx="127" cy="164" r="6.5" fill="var(--white)" />
      </KitmanKennel>
    </LegalTop>
    <LegalSplit :left="home" :right="out" />
    <LegalBody>
      <section>
        <h2>The sandbox</h2>
        <div>
          <p>
            It’s on from the start. An agent reaches Kitman, its model, package registries, your git host and the hosts
            you allow. Blocks win over everything.
          </p>
          <p>
            Nobody can switch it off from the web. That takes a setting on your own machine. Switch it off, and an agent
            can do anything you can, as you. Antigravity only runs that way.
          </p>
          <p>
            <b>Know this:</b> give a Runner a Claude token, and the agent can read that token. An Anthropic API key it
            can use, but not read. On a Mac, Claude Code signs in from your Keychain, and the agent can reach that login.
          </p>
          <NuxtLink to="/docs/run/sandbox" class="more">What the sandbox stops<SiteIcon name="arrow" /></NuxtLink>
        </div>
      </section>
      <section>
        <h2>Secrets</h2>
        <div>
          <ul>
            <li>You can set one or replace it. Nobody can read it back.</li>
            <li>Each is encrypted with a key of its own.</li>
            <li>Each names the hosts it may go to.</li>
            <li>In the default sandbox, the agent holds a stand-in. The real value is swapped in outside.</li>
            <li>Their values are cut from the transcript Kitman shows.</li>
          </ul>
        </div>
      </section>
      <section>
        <h2>Who decides</h2>
        <div>
          <p>
            In the sandbox, an agent can’t approve its own work, open the network or turn on full auto. Those take a
            person. Kitman keeps an audit trail.
          </p>
        </div>
      </section>
      <section>
        <h2>Found a hole?</h2>
        <div>
          <p>
            Tell us in private. Say what an attacker can reach, and how. We reply within five working days, and keep you
            posted until it’s fixed.
          </p>
          <a :href="`${site.repo}/security/advisories/new`" class="button button-ball">Report it</a>
          <p>
            Test on your own Workspace or your own installation. Leave other people’s data alone, don’t slow the service
            down, and don’t run scanners against it.
          </p>
          <p>Fixes ship in the latest release only. If you host Kitman yourself, stay on it.</p>
        </div>
      </section>
    </LegalBody>
  </div>
</template>

<style scoped>
.kennel {
  width: clamp(200px, 26vw, 340px);
  margin-bottom: -6px;
}
</style>
