import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runnerPackage, RunnerPackageTargets } from '../../apps/cli/src/runner-package'

const os = process.env.RUNNER_OS ?? 'linux'
const architecture = process.env.RUNNER_ARCH
const target = RunnerPackageTargets.find(each => each.os === os && each.architecture === architecture)
if (target === undefined) {
  throw new Error('RUNNER_OS must be linux or darwin, and RUNNER_ARCH amd64 or arm64')
}

const sourceDateEpoch = process.env.SOURCE_DATE_EPOCH ?? '0'
if (!/^\d+$/.test(sourceDateEpoch)) throw new Error('SOURCE_DATE_EPOCH must be an integer')

const version = process.env.RUNNER_VERSION ?? '0.0.0-dev'
const outputDirectory = resolve(process.env.RUNNER_PACKAGE_OUTPUT ?? 'release/runner/dist')
const { bunTarget, name } = runnerPackage(target, version)
const stagingDirectory = join(outputDirectory, name)
const binaryPath = join(stagingDirectory, 'kitman-runner')
const archivePath = join(outputDirectory, `${name}.tar.gz`)

rmSync(stagingDirectory, { recursive: true, force: true })
mkdirSync(stagingDirectory, { recursive: true })
mkdirSync(outputDirectory, { recursive: true })

const exitReason = (result: { readonly exitCode: number | null; readonly signalCode?: string | number }) =>
  result.exitCode === null ? `signal:${result.signalCode ?? 'unknown'}` : String(result.exitCode)

const runScript = (failure: string, script: string, ...args: readonly string[]) => {
  const ran = Bun.spawnSync({
    cmd: ['bun', join(import.meta.dir, '../../scripts', script), ...args],
    stdout: 'pipe',
    stderr: 'pipe'
  })
  if (ran.exitCode !== 0) throw new Error(`${failure}:${exitReason(ran)}:${ran.stderr.toString().trim()}`)

  return ran.stdout.toString().trim()
}

const compileRunner = (runnerTarget: string, outfile: string, ...flags: readonly string[]) =>
  runScript(
    'runner_compile_failed',
    'compile-kitman.ts',
    'apps/cli/src/index.ts',
    runnerTarget,
    outfile,
    '--helper-scripts',
    ...flags
  )

// Only a native Runner can record, and its order files serve every target.
const recordingDirectory = mkdtempSync(join(tmpdir(), 'kitman-runner-recording-'))
try {
  const nativeRunner = join(recordingDirectory, 'kitman')
  compileRunner(`bun-${process.platform}-${process.arch}`, nativeRunner)
  const orderFiles = runScript(
    'runner_bytecode_order_failed',
    'record-runner-bytecode-order.ts',
    nativeRunner,
    recordingDirectory
  )
  compileRunner(bunTarget, binaryPath, `--bytecode-order=${orderFiles}`)
} finally {
  rmSync(recordingDirectory, { recursive: true, force: true })
}

writeFileSync(
  join(stagingDirectory, 'release.json'),
  `${JSON.stringify({ contract: 'runner-trust-distribution.v1', version, os, architecture, sourceDateEpoch }, null, 2)}\n`,
  'utf8'
)

// Runner trust relies on reproducible archive digests. Bun.Archive does not guarantee GNU tar's deterministic output.
const tar = Bun.spawnSync({
  cmd: [
    'tar',
    '--sort=name',
    `--mtime=@${sourceDateEpoch}`,
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '-czf',
    archivePath,
    '-C',
    outputDirectory,
    name
  ],
  stdout: 'pipe',
  stderr: 'pipe'
})
if (tar.exitCode !== 0) {
  throw new Error(`runner_archive_failed:${exitReason(tar)}:${new TextDecoder().decode(tar.stderr).trim()}`)
}

const digest = Bun.spawnSync({ cmd: ['sha256sum', archivePath], stdout: 'pipe', stderr: 'pipe' })
if (digest.exitCode !== 0) {
  throw new Error(`runner_digest_failed:${exitReason(digest)}:${new TextDecoder().decode(digest.stderr).trim()}`)
}
process.stdout.write(
  JSON.stringify({
    contract: 'runner-trust-distribution.v1',
    os,
    architecture,
    package: archivePath,
    digest: new TextDecoder().decode(digest.stdout).trim().split(/\s+/)[0]
  }) + '\n'
)
