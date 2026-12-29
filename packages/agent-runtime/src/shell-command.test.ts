import { describe, expect, it } from '@effect/vitest'
import { commandUse } from './shell-command'

describe('commandUse', () => {
  it.each(['sleep 560', 'sleep 9m && echo waited', 'for i in $(seq 1 9); do sleep 60; done', 'sleep 5 # bun test'])(
    'only waits in %s',
    command => {
      expect(commandUse(command)).toBe('waits')
    }
  )

  it.each([
    'sleep 560; tail -5 build.log',
    'sleep 540 && kitman run show 01a2 --json 2>&1 | head -4',
    "until grep -qE 'passed|failed' build.log 2>/dev/null; do sleep 5; done; cat build.log",
    'timeout 500 sleep 300; s=$(gh pr view 4 --json state); echo "now $(date): $s"',
    'sleep 60; curl -s https://api.example.com/health | grep -q ok',
    'sleep 60; sed -n 1,5p a.log'
  ])('polls in %s', command => {
    expect(commandUse(command)).toBe('polls')
  })

  it.each(['cat a.ts', "rg 'a > b; rm' src", 'git -C app log --oneline | head -3'])('looks in %s', command => {
    expect(commandUse(command)).toBe('looks')
  })

  it.each([
    'bun test',
    'ls && bun test',
    'sleep 1\nbun test',
    'cat x; bun run build',
    'cat $(bun run build)',
    'echo "$(bun test)"',
    'cat `bun run build`',
    'sleep 5 & bun test',
    'echo a > a.ts',
    'cat > a.ts <<EOF\na\nEOF',
    'cat a.ts > /dev/nullable',
    '$command',
    'sed -i s/a/b/ a.ts',
    'sleep 60; curl -s -X POST https://api.example.com/jobs',
    'git commit -m "sleep 5"',
    "sleep 1; echo 'open",
    'sleep 1; (tail a.log',
    `sleep 1 # ${'x'.repeat(20_000)}`
  ])('works in %s', command => {
    expect(commandUse(command)).toBe('works')
  })
})
