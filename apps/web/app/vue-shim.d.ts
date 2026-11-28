// ponytail: under bun, vue-tsc loads no .vue file, so CI sees each .vue import as a generic component; vue-tsc under node checks the real ones.
declare module '*.vue' {
  import type { DefineComponent } from 'vue'

  const component: DefineComponent
  export default component
}
