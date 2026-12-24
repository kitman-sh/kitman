// Plain Bun, no workspace dependencies, as compile-kitman.ts: it runs where only the CLI's production packages are installed.
import { Database } from 'bun:sqlite'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- this script runs without Effect, as above
import { generateKeyPairSync } from 'node:crypto'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { join, resolve } from 'node:path'

const [binaryArgument, outputArgument] = process.argv.slice(2)

if (binaryArgument === undefined || outputArgument === undefined)
  throw new Error('usage: record-runner-bytecode-order.ts <native-runner> <output-directory>')

const binary = resolve(binaryArgument)

const outputDirectory = resolve(outputArgument)

const UnreachableApiUrl = 'http://127.0.0.1:9'

const ApiUnreachable = 'Runner start: first heartbeat failed, trying again'

const RecordingTimeoutMs = 120_000

const FixtureText = 'recorded'

mkdirSync(outputDirectory, { recursive: true })

// The real path: `opencode-read` refuses a database whose path leaves its directory.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'kitman-bytecode-order-')))

try {
  const runnerOrder = freshOrderFile('runner.order')
  await recordRunnerStart(runnerOrder)
  assertRecorded(runnerOrder)

  const opencodeReadOrder = freshOrderFile('opencode-read.order')
  recordOpencodeRead(opencodeReadOrder)
  assertRecorded(opencodeReadOrder)

  // Most important first, as --bytecode-order takes them.
  process.stdout.write(`${runnerOrder},${opencodeReadOrder}\n`)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

function freshOrderFile(name: string) {
  const orderFile = join(outputDirectory, name)
  rmSync(orderFile, { force: true })

  return orderFile
}

function assertRecorded(orderFile: string) {
  const size = statSync(orderFile, { throwIfNoEntry: false })?.size ?? 0

  if (size === 0) throw new Error(`${orderFile} is missing or empty`)
}

// oxlint-disable-next-line effecttsgo/async-function -- this script runs without Effect, as above
async function recordRunnerStart(orderFile: string) {
  const credentialFile = join(scratch, 'runner.json')
  writeFileSync(credentialFile, JSON.stringify(throwawayCredential()), { mode: 0o600 })

  const runner = Bun.spawn([binary, 'runner', 'start', '--credential-file', credentialFile], {
    ...recording(orderFile),
    stdout: 'ignore',
    stderr: 'pipe'
  })

  const decoder = new TextDecoder()
  let printed = ''

  for await (const chunk of runner.stderr) {
    printed += decoder.decode(chunk, { stream: true })

    if (printed.includes(ApiUnreachable)) break
  }

  // Bun writes the order as the process exits, so the Runner must end by itself.
  runner.kill('SIGTERM')
  await runner.exited

  if (!printed.includes(ApiUnreachable))
    throw new Error(`kitman runner start did not report the API as unreachable: ${printed.trim()}`)
}

function recordOpencodeRead(orderFile: string) {
  const database = join(scratch, 'opencode.db')
  createOpencodeDatabase(database)

  const request = {
    store: { database, confinedTo: scratch },
    look: { find: { worktree: scratch, startedAt: 0 }, closedTo: 0, saidAt: null, open: [], recordedTo: 0 }
  }

  const reader = Bun.spawnSync([binary, 'opencode-read'], {
    ...recording(orderFile),
    stdin: Buffer.from(JSON.stringify(request)),
    stdout: 'pipe',
    stderr: 'pipe'
  })

  if (reader.exitCode !== 0 || !reader.stdout.toString().includes(FixtureText))
    throw new Error(`kitman opencode-read did not read the fixture: ${reader.stderr.toString().trim()}`)
}

/** Only what the start-ups need: the builder's environment could change what they load. */
function recording(orderFile: string) {
  return {
    cwd: scratch,
    env: { HOME: scratch, BUN_BYTECODE_ORDER_OUT: orderFile },
    timeout: RecordingTimeoutMs,
    killSignal: 'SIGKILL'
  } as const
}

function throwawayCredential() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')

  return {
    apiUrl: UnreachableApiUrl,
    runnerId: 'runner-bytecode-order',
    agentId: 'agent-bytecode-order',
    hostId: 'host-bytecode-order',
    privateKeyJwk: privateKey.export({ format: 'jwk' }),
    publicKeyJwk: publicKey.export({ format: 'jwk' })
  }
}

/** One finished session in the tables OpenCode 2.2 writes, with the columns `opencode-read` queries. */
function createOpencodeDatabase(path: string) {
  using db = new Database(path)

  db.run('create table session_v2 (id text primary key, directory text, parent_id text, time_created integer)')
  db.run(
    'create table session_message (id text primary key, session_id text, type text, seq integer, time_updated integer, data text)'
  )
  db.run('create table session_part (message_id text, ordinal integer, data text)')
  db.run('insert into session_v2 values (?, ?, null, 1)', ['ses_1', scratch])
  db.run("insert into session_message values ('msg_1', 'ses_1', 'assistant', 1, 1, ?)", [
    JSON.stringify({ model: { providerID: 'provider', id: 'model' }, time: { completed: 1 } })
  ])
  db.run("insert into session_part values ('msg_1', 0, ?)", [JSON.stringify({ type: 'text', text: FixtureText })])
}
