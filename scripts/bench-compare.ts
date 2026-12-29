// Throwaway: CI's lint before and after on one host. Never merge.
const run = (name: string, code: string) => {
  const start = performance.now()
  const { exitCode, resourceUsage } = Bun.spawnSync(
    ['bun', 'run', '--parallel', '--no-exit-on-error', code, 'lint:templates', 'format:check'],
    { stdout: 'ignore', stderr: 'ignore' }
  )
  console.log(
    `BENCH ${name} ${((performance.now() - start) / 1000).toFixed(1)} s wall, ${(Number(resourceUsage.cpuTime.total) / 1e6).toFixed(0)} CPU s, exit ${exitCode}`
  )
}
for (let round = 0; round < 5; round += 1)
  for (const [name, code] of round % 2
    ? [
        ['new', 'lint:code'],
        ['old', 'lint:old']
      ]
    : [
        ['old', 'lint:old'],
        ['new', 'lint:code']
      ])
    run(name!, code!)
process.exit(1)
