// vue-tsc patches tsc through an fs.readFileSync hook that Bun's require bypasses, so under Bun (`node` in the CI
// image) it would check no .vue file. Load tsc through that hook in both runtimes.
const Module = require('node:module')

const fs = require('node:fs')

const loadJs = Module._extensions['.js']

const isTsc = filename => /[\\/]lib[\\/]tsc\.js$/.test(filename)

Module._extensions['.js'] = (module, filename) => {
  if (!isTsc(filename)) return loadJs(module, filename)

  const source = fs.readFileSync(filename, 'utf8')

  if (!source.includes('proxyCreateProgram'))
    throw new Error(`vue-tsc did not patch ${filename}, so it would check no .vue file`)

  module._compile(source, filename)
}

require('vue-tsc').run()
