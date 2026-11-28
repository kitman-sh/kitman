declare module '*?raw' {
  const content: string
  export default content
}

interface ImportMeta {
  glob<Module>(
    pattern: string,
    options: { readonly query: '?raw'; readonly import: 'default'; readonly eager: true }
  ): Record<string, Module>
}
