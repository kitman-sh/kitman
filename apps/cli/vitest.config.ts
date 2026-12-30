import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { configDefaults, defineConfig } from 'vitest/config'
import { realVmTests, realVmTestsAsked } from './real-vm-tests.ts'

const runsRealVmTests = Effect.runSync(Config.option(Config.String('KITMAN_TEST_ENVIRONMENTS'))).pipe(
  Option.contains(realVmTestsAsked.KITMAN_TEST_ENVIRONMENTS)
)

// Said last, where a cut-off output still shows it, and on stderr, as a reporter may write a report to stdout.
if (!runsRealVmTests)
  process.once('exit', () =>
    process.stderr.write(
      `Not run: the real-VM tests, apps/cli/${realVmTests}. CI's environments jobs do, and \`bun run test:environments\`.\n`
    )
  )

export default defineConfig({
  // A test here takes under a second alone, but the suite also runs on a Runner beside other Steps' work: one took
  // 22 seconds at a load average of 48 on 24 cores.
  // Stopping the Engine's and Egress's services after their last test also slows down there, so a hook's limit only ends a hang.
  test: {
    testTimeout: 60_000,
    hookTimeout: 600_000,
    exclude: [...configDefaults.exclude, ...(runsRealVmTests ? [] : [realVmTests])],
    setupFiles: ['@kitman/mcp/code-mode.test-setup'],
    globalSetup: [
      ...(runsRealVmTests ? ['./src/real-vm-turn.test-global-setup.ts'] : []),
      './src/shared-images.test-global-setup.ts'
    ]
  }
})
