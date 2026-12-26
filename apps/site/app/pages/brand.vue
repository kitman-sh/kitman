<script setup lang="ts">
usePage({
  title: 'The Kitman brand',
  description: 'The logo, the colours, the type, the dog and how it talks. Take what you need.'
})
</script>

<template>
  <div>
    <BrandHero />
    <BrandLogos id="logo" />
    <BrandAnatomy />
    <BrandRoom />
    <BrandFields />
    <BrandIcons />
    <BrandDonts />
    <BrandColours id="colour" />
    <BrandType id="type" />
    <BrandDots />
    <BrandYard id="dog" />
    <BrandTricks />
    <BrandMoves id="motion" />
    <BrandVoice id="voice" />
  </div>
</template>
