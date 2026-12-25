export default {
  vue: {
    linter: {
      preset: 'nuxt',
      rules: {
        'vue/multi-word-component-names': 'off',
        'vue/no-v-html': 'error',
        'vue/no-mutating-props': 'error',
        'script/no-side-effects-in-computed-properties': 'error',
        'nuxt/prefer-import-meta': 'error'
      }
    }
  }
}
