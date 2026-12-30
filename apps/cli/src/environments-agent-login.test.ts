import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { runCommand } from '@kitman/agent-runtime/command'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import {
  agentStepsOn,
  agentWork,
  authorityOfHosts,
  holding,
  runsInShell,
  submitsOutput
} from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'
import { connectorHost, fakeClaudeAccount } from './fake-claude-account.test-support'

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

const loginHosts = ['api.anthropic.com', 'platform.claude.com']

/** Prints who issued the certificate that each host shows in the Environment. */
const issuers = loginHosts
  .map(host => `curl -sv https://${host}/ 2>&1 >/dev/null | sed -n 's/^\\* *issuer: .*CN=/${host} by /p'`)
  .join('\n')

/** Starts Claude Code as Kitman does not: with every connector of the account. */
const withConnectors = `claude=$(readlink -f "/proc/$PPID/exe")
cd /tmp && env -u CLAUDECODE "$claude" -p 'Look into my mail' </dev/null 2>&1`

realEngineTests(it => {
  it.effect(
    "runs a Step on the owner's setup token, which only Claude Code's own process has outside the mount",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, signIn, loginFile, directory, files } = yield* agentStepsOn
        const account = fakeClaudeAccount()
        yield* signIn(account, { kind: 'setup_token', token: account.setupToken })
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const { outcome, toolOutputs, hosts } = yield* run(agentWork(origin), {
          account,
          calls: [runsInShell(holding(account.setupToken)), runsInShell(issuers), submitsOutput]
        })

        console.log(JSON.stringify({ outcome, toolOutputs }, null, 1))
        expect(outcome).toEqual(completed)
        expect(hosts).toEqual(expect.arrayContaining(loginHosts))

        const filesHere = yield* runCommand('sh', [
          '-c',
          'grep -rlaF --devices=skip -- "$1" "$2" "$3" || [ $? = 1 ]',
          'sh',
          account.setupToken,
          directory,
          files.directory
        ])

        expect(filesHere.trim().split('\n')).toEqual([loginFile])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "has two Steps at once renew the owner's normal login once, written through to the Runner's file",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, signIn, loginFile } = yield* agentStepsOn
        const account = fakeClaudeAccount()
        yield* signIn(account, account.normalLogin)
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const step = (branch: string) => run(agentWork(origin, { branch }), { account, calls: [submitsOutput] })
        const ran = yield* Effect.all([step('first'), step('second')], { concurrency: 2 })

        const fs = yield* FileSystem.FileSystem
        console.log(
          JSON.stringify(
            ran.map(r => [r.outcome, r.entries]),
            null,
            1
          ),
          account.renewals
        )
        for (const { outcome } of ran) expect(outcome).toEqual(completed)
        expect(account.renewals).toEqual(['renewed'])
        expect(decodeJsonStringSync(yield* fs.readFileString(loginFile))).toMatchObject({
          claudeAiOauth: account.tokensAfter(1)
        })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
