import withNuxt from './.nuxt/eslint.config.mjs'

export default withNuxt({
  name: 'kitman/strict-ui',
  rules: {
    '@typescript-eslint/no-explicit-any': 'error',
    '@typescript-eslint/no-restricted-types': [
      'error',
      {
        types: {
          'Record<string, unknown>': {
            message:
              'Do not use Record<string, unknown>. Model the value with a named domain type or a validated JSON type instead.'
          }
        }
      }
    ],
    'nuxt/prefer-import-meta': 'error',
    'vue/no-mutating-props': 'error',
    'vue/no-side-effects-in-computed-properties': 'error',
    'vue/no-v-html': 'error'
  }
})
