// Plain Bun, no workspace dependencies: it runs where only the CLI's production packages are installed.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- this script runs without Effect, as above
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'

/** The secure-exec sidecar package each released Bun target needs; `@kitman/mcp` extracts it from the binary. */
const SidecarPackages = new Map([
  ['bun-linux-x64', '@secure-exec/sidecar-linux-x64-gnu'],
  ['bun-linux-arm64', '@secure-exec/sidecar-linux-arm64-gnu'],
  ['bun-darwin-x64', '@secure-exec/sidecar-darwin-x64'],
  ['bun-darwin-arm64', '@secure-exec/sidecar-darwin-arm64']
])

const HelperScriptsFlag = '--helper-scripts'

const AotFlag = '--aot'

const BytecodeOrderFlag = '--bytecode-order='

const args = process.argv.slice(2)

const bytecodeOrder = args.filter(arg => arg.startsWith(BytecodeOrderFlag))

const [entrypoint, target, outfile] = args.filter(
  arg => arg !== HelperScriptsFlag && arg !== AotFlag && !arg.startsWith(BytecodeOrderFlag)
)

if (entrypoint === undefined || target === undefined || outfile === undefined)
  throw new Error(
    `usage: compile-kitman.ts <entrypoint> <bun-target> <outfile> [${HelperScriptsFlag}] [${AotFlag} | ${BytecodeOrderFlag}<files>]`
  )

const aot = args.includes(AotFlag)

if (aot && bytecodeOrder.length > 0)
  throw new Error(`--bytecode-order cannot be used with ${AotFlag}: it orders the bytecode of bun build`)

// Bun compiles unordered, without a warning, when the flag names no file.
if (bytecodeOrder.includes(BytecodeOrderFlag))
  throw new Error('--bytecode-order needs the order files, most important first')

const hostTarget = `bun-${process.platform}-${process.arch}`

if (aot && target !== hostTarget)
  throw new Error(
    `${AotFlag} cannot build ${target} on ${hostTarget}: bun compile does not cross-compile, so build it on its own platform`
  )

const sidecarPackage = SidecarPackages.get(target)

if (sidecarPackage === undefined)
  throw new Error(`unsupported target ${target}: use one of ${[...SidecarPackages.keys()].join(', ')}`)

const core = createRequire(createRequire(`${import.meta.dir}/../apps/mcp/package.json`).resolve('secure-exec')).resolve(
  '@secure-exec/core'
)

let sidecarManifest: string

try {
  sidecarManifest = createRequire(createRequire(core).resolve('@secure-exec/sidecar')).resolve(
    `${sidecarPackage}/package.json`
  )
} catch {
  throw new Error(
    `${sidecarPackage} is not installed, so ${target} would have no Code Mode sandbox; install it with bun install --os and --cpu`
  )
}

// srt's Linux seccomp helper: a compiled Runner extracts it, since srt cannot find it beside its embedded modules.
const applySeccomp = target.startsWith('bun-linux-')
  ? [
      nextTo(
        createRequire(`${import.meta.dir}/../packages/agent-runtime/package.json`).resolve(
          '@anthropic-ai/sandbox-runtime/dist/cli.js'
        ),
        `../vendor/seccomp/${target.endsWith('arm64') ? 'arm64' : 'x64'}/apply-seccomp`
      )
    ]
  : []

// The scripts a Runner mounts into helper containers or runs in srt, for the Runner's compile only, as extensionless
// copies: Bun embeds those as files, while a `.ts` entrypoint or a file import would be bundled as code.
const helperScriptDirectory = args.includes(HelperScriptsFlag)
  ? mkdtempSync(`${tmpdir()}/kitman-helper-scripts-`)
  : undefined

try {
  const helperScripts = ['egress-proxy', 'tcp-forwarder', 'half-close-relay'].flatMap(name => {
    if (helperScriptDirectory === undefined) return []

    const copy = `${helperScriptDirectory}/${name}`

    copyFileSync(`${import.meta.dir}/../packages/agent-runtime/src/${name}.ts`, copy)

    return [copy]
  })

  const compile = Bun.spawnSync({
    cmd: [
      'bun',
      ...(aot
        ? ['compile', '--trim']
        : // Precompiled bytecode: the runner, and each step MCP server it starts, answers in ~95 ms instead of ~220 ms.
          ['build', '--compile', '--bytecode', ...bytecodeOrder]),
      '--production',
      '--keep-names',
      '--format=esm',
      '--no-compile-autoload-bunfig',
      `--target=${target}`,
      entrypoint,
      nextTo(sidecarManifest, 'secure-exec-sidecar'),
      nextTo(core, '../commands/sh'),
      ...applySeccomp,
      ...helperScripts,
      '--asset-naming=[name]-[hash].[ext]',
      `--outfile=${outfile}`
    ],
    stdout: 'inherit',
    stderr: 'inherit'
  })

  if (compile.exitCode === null) {
    process.stderr.write(`bun build terminated by signal ${compile.signalCode ?? 'unknown'}\n`)
    process.exitCode = 1
  } else {
    process.exitCode = compile.exitCode
  }
} finally {
  if (helperScriptDirectory !== undefined) rmSync(helperScriptDirectory, { recursive: true, force: true })
}

function nextTo(file: string, relative: string) {
  return Bun.fileURLToPath(new URL(relative, Bun.pathToFileURL(file)))
}
