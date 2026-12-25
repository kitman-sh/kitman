// Fallback module declaration for tools that do not run the vize TypeScript 7.1 content mapper.
declare module '*.vue' {
  import type { DefineComponent } from 'vue'

  const component: DefineComponent
  export default component
}
