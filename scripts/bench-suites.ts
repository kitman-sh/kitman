// Throwaway: how long each suite of test:rest takes alone. Never merge.
import { restCommands } from './test-rest'
const se = 'bun run --filter @kitman-sh/software-engineering '
const commands = [...restCommands.filter(run => !run.startsWith(se)), ...['test:kit-contract', 'test:release-flows-contract', 'test:unit'].map(part => se + part)]
for (let round = 0; round < 2; round += 1)
  for (const command of commands) {
    const start = performance.now()
    const { exitCode, resourceUsage } = Bun.spawnSync(['sh', '-c', command], { env: { ...process.env, VITEST_MAX_WORKERS: '2', GOMAXPROCS: '2' }, stdout: 'ignore', stderr: 'ignore' })
    console.log(`BENCH ${((performance.now() - start) / 1000).toFixed(1)} s, ${(Number(resourceUsage.cpuTime.total) / 1e6).toFixed(1)} CPU s, exit ${exitCode}: ${command}`)
  }
process.exit(1)
