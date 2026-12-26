<script setup lang="ts">
import { conductorRows, pickConductor, pickKitman } from '#shared/compare'

usePage({
  title: 'Kitman and Conductor, side by side',
  description: 'Two good ways to work with coding agents. What each one does, with sources, and when to pick which.'
})
</script>

<template>
  <div>
    <CompareTop
      title="Kitman and Conductor, side by side"
      says="Two good ways to work with coding agents. In Conductor you lead the band. With Kitman you throw a ball."
    >
      <CompareBaton />
    </CompareTop>
    <aside class="wrap">
      <p>
        <b>Two Conductors.</b> This page is about the app from
        <a href="https://www.conductor.build">conductor.build</a>. Kitman also has a Loop called
        <NuxtLink to="/docs/loops/conductor">Conductor</NuxtLink>, which takes a pull request the last mile to merged.
        They have nothing to do with each other.
      </p>
    </aside>
    <CompareTable other="Conductor" :rows="conductorRows" />
    <ComparePicks
      their-title="Pick Conductor if"
      :theirs="pickConductor"
      our-title="Pick Kitman if"
      :ours="pickKitman"
    />
    <CompareClose />
  </div>
</template>

<style scoped>
aside {
  padding-block: clamp(36px, 4vw, 52px);
}

p {
  max-width: 38em;
  font-size: 20px;
}
</style>
