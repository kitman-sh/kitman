// The reader's source needs modules the npm package only has inside its bundles, and the bundled CLI is `kitman opencode-read`.
process.argv.splice(2, 0, 'opencode-read')

await import('./index.js')
