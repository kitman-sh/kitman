import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { addConfigReference, MarketplaceReferences, type MarketplaceReference } from './marketplace'

const triage: MarketplaceReference = {
  id: 'sentry-triage',
  kind: 'kit',
  name: 'Sentry triage',
  publisher: 'Acme',
  description: 'Turns new Sentry issues into triaged Tasks.',
  category: 'Operations',
  package: '@acme/sentry-triage',
  source: { type: 'npm', version: '^2.3.0' },
  loops: [
    { id: 'sentry-triage', export: 'sentryTriage' },
    { id: 'sentry-digest', export: 'sentryDigest' }
  ]
}

const packageJson = `{
    "name": "acme-config",
    "dependencies": {
        "@kitman-sh/sdk": "^0.4.0"
    }
}
`

const changed = (result: ReturnType<typeof addConfigReference>, path: string) =>
  result.changes.find(change => change.path === path)?.content

describe('Adding a reference to a configuration', () => {
  test('depends on the package in its own indent, imports its Kit and extends it first', () => {
    const result = addConfigReference(
      {
        packageJson,
        config: `import { defineKit } from '@kitman-sh/sdk/loop'
import greet from './loops/greet'

export default defineKit({
  loops: [greet]
})
`
      },
      triage
    )

    expect(changed(result, 'package.json')).toBe(`{
    "name": "acme-config",
    "dependencies": {
        "@kitman-sh/sdk": "^0.4.0",
        "@acme/sentry-triage": "^2.3.0"
    }
}
`)
    expect(changed(result, 'kitman.config.ts')).toBe(`import { defineKit } from '@kitman-sh/sdk/loop'
import greet from './loops/greet'
import acmeSentryTriage from '@acme/sentry-triage'

export default defineKit({
  extends: [acmeSentryTriage],
  loops: [greet]
})
`)
    expect(result.placed).toBe(true)
  })

  test('keeps a multi-line extends list one entry a line, and a git package depends on its repository', () => {
    const result = addConfigReference(
      {
        packageJson: '{ "name": "acme-config" }',
        config: `import { defineKit } from '@kitman-sh/sdk/loop'
import base from '@acme/base'

export default defineKit({
  extends: [
    base
  ]
})
`
      },
      { ...triage, source: { type: 'git', url: 'https://github.com/acme/sentry-triage', ref: 'v2' } }
    )

    expect(JSON.parse(changed(result, 'package.json') ?? '{}')).toEqual({
      name: 'acme-config',
      dependencies: { '@acme/sentry-triage': 'git+https://github.com/acme/sentry-triage#v2' }
    })
    expect(changed(result, 'kitman.config.ts')).toContain(`  extends: [
    acmeSentryTriage,
    base
  ]`)
  })

  test('imports after a multi-line import, never inside it', () => {
    const result = addConfigReference(
      {
        packageJson,
        config: `import {
  defineKit
} from '@kitman-sh/sdk/loop'

export default defineKit({
  extends: []
})
`
      },
      triage
    )

    expect(changed(result, 'kitman.config.ts')).toBe(`import {
  defineKit
} from '@kitman-sh/sdk/loop'
import acmeSentryTriage from '@acme/sentry-triage'

export default defineKit({
  extends: [acmeSentryTriage]
})
`)
  })

  test('extends it ahead of the Kits a configuration names by a variable or computes', () => {
    const config = (kits: string) =>
      changed(
        addConfigReference(
          {
            packageJson,
            config: `import { defineKit } from '@kitman-sh/sdk/loop'
import { base, more, pick } from './kits'

export default defineKit({
  extends: ${kits}, // ours
  agents: { a: { size: 8 / 4 } }
})
`
          },
          triage
        ),
        'kitman.config.ts'
      )

    expect(config('base.all')).toContain('  extends: [acmeSentryTriage, ...base.all], // ours\n')
    expect(config('pick(base.concat(more), `a,}`)')).toContain(
      '  extends: [acmeSentryTriage, ...pick(base.concat(more), `a,}`)], // ours\n'
    )
    expect(config("/}/.test('x') ? base : more")).toContain(
      "  extends: [acmeSentryTriage, .../}/.test('x') ? base : more], // ours\n"
    )
  })

  test('writes a configuration that extends it where the Team has none', () => {
    const result = addConfigReference({ packageJson, config: undefined }, triage)

    expect(result.placed).toBe(true)
    expect(changed(result, 'kitman.config.ts')).toBe(`import { defineKit } from '@kitman-sh/sdk/loop'
import acmeSentryTriage from '@acme/sentry-triage'

export default defineKit({
  extends: [acmeSentryTriage]
})
`)
  })

  test('imports after a whole import statement, before a comment or a declaration that follows it', () => {
    const commented = addConfigReference(
      {
        packageJson,
        config: `import { defineKit } from '@kitman-sh/sdk/loop' // factory
export default defineKit({ extends: [] })
`
      },
      triage
    )

    expect(changed(commented, 'kitman.config.ts')).toBe(`import { defineKit } from '@kitman-sh/sdk/loop' // factory
import acmeSentryTriage from '@acme/sentry-triage'
export default defineKit({ extends: [acmeSentryTriage] })
`)

    const adjacent = addConfigReference(
      {
        packageJson,
        config: `import { defineKit } from '@kitman-sh/sdk/loop';export default defineKit({})\n`
      },
      triage
    )

    expect(changed(adjacent, 'kitman.config.ts')).toBe(
      `import { defineKit } from '@kitman-sh/sdk/loop';
import acmeSentryTriage from '@acme/sentry-triage'
export default defineKit({ extends: [acmeSentryTriage] })\n`
    )
  })

  test('imports a Kit under a name that is neither a keyword nor already bound', () => {
    const keyword = addConfigReference({ packageJson, config: undefined }, { ...triage, package: 'class' })

    expect(keyword.placed).toBe(true)
    expect(changed(keyword, 'kitman.config.ts')).toContain("import class2 from 'class'\n")
    expect(changed(keyword, 'kitman.config.ts')).toContain('extends: [class2]')

    const bound = addConfigReference(
      {
        packageJson,
        config: `import { defineKit } from '@kitman-sh/sdk/loop'
import acmeSentryTriage from './local'

export default defineKit({ loops: acmeSentryTriage })
`
      },
      triage
    )

    expect(bound.placed).toBe(true)
    expect(changed(bound, 'kitman.config.ts')).toContain(
      "import acmeSentryTriage2 from '@acme/sentry-triage'\n\nexport default defineKit({ extends: [acmeSentryTriage2], loops: acmeSentryTriage })"
    )
  })

  test('extends a Kit the configuration imports but does not extend, under the name it imports it as', () => {
    const imported = `import { defineKit } from '@kitman-sh/sdk/loop'
import triage from '@acme/sentry-triage'

export default defineKit({ loops: [triage.loops.sentryDigest] })
`

    const result = addConfigReference({ packageJson, config: imported }, triage)

    expect(result.placed).toBe(true)
    expect(changed(result, 'kitman.config.ts')).toBe(`import { defineKit } from '@kitman-sh/sdk/loop'
import triage from '@acme/sentry-triage'

export default defineKit({ extends: [triage], loops: [triage.loops.sentryDigest] })
`)

    const extended = `import { defineKit } from '@kitman-sh/sdk/loop'
import triage from '@acme/sentry-triage'

export default defineKit({ extends: [triage] })
`

    const overridden = `import { defineKit } from '@kitman-sh/sdk/loop'
import triage from '@acme/sentry-triage'

const options = { extends: [] }

export default defineKit({ extends: [triage], ...options })
`

    expect(changed(addConfigReference({ packageJson, config: overridden }, triage), 'kitman.config.ts')).toContain(
      'extends: [triage, ...(config.extends ?? [])]'
    )

    const computed = `import { defineKit } from '@kitman-sh/sdk/loop'
import triage from '@acme/sentry-triage'

const key = 'metadata'

export default defineKit({ extends: [], [key]: [triage] })
`

    expect(changed(addConfigReference({ packageJson, config: computed }, triage), 'kitman.config.ts')).toContain(
      'extends: [triage, ...(config.extends ?? [])]'
    )

    const unchanged = addConfigReference({ packageJson, config: extended }, triage)

    expect(unchanged.placed).toBe(true)
    expect(changed(unchanged, 'kitman.config.ts')).toBeUndefined()
  })

  test('extends it in a configuration defineKit is given whole', () => {
    const given = (argument: string) =>
      changed(
        addConfigReference(
          {
            packageJson,
            config: `import { defineKit } from '@kitman-sh/sdk/loop'
import { shared, make } from './shared'

export default defineKit(${argument})
`
          },
          triage
        ),
        'kitman.config.ts'
      )

    expect(given('shared')).toContain(
      'export default defineKit({ ...shared, extends: [acmeSentryTriage, ...(shared.extends ?? [])] })\n'
    )
    expect(given('make<A, B>()')).toContain(
      'export default defineKit((config => ({ ...config, extends: [acmeSentryTriage, ...(config.extends ?? [])] }))(make<A, B>()))\n'
    )
    expect(given('{ loops: [first], ...shared }')).toContain(
      'export default defineKit((config => ({ ...config, extends: [acmeSentryTriage, ...(config.extends ?? [])] }))({ loops: [first], ...shared }))\n'
    )
    expect(given('/*config*/{ extends: base }')).toContain(
      'export default defineKit(/*config*/{ extends: [acmeSentryTriage, ...base] })\n'
    )
  })

  test('does not place it in a configuration that does not call defineKit', () => {
    const result = addConfigReference({ packageJson, config: 'export default { extends: [] }\n' }, triage)

    expect(result.placed).toBe(false)
    expect(changed(result, 'kitman.config.ts')).toBeUndefined()
  })

  test('does not place it in extends it can see is not a list, which a spread would break at load', () => {
    const result = (call: string) =>
      addConfigReference(
        { packageJson, config: `import { defineKit } from '@kitman-sh/sdk/loop'\n\nexport default ${call}\n` },
        triage
      )

    const calls = [
      'defineKit({ extends: 42 })',
      "defineKit({ extends: 'sentry' })",
      'defineKit({ extends: { triage } })',
      'defineKit({ extends: (undefined) })',
      'defineKit(42)'
    ]

    expect(calls.filter(call => result(call).placed)).toEqual([])
    expect(calls.filter(call => changed(result(call), 'kitman.config.ts') !== undefined)).toEqual([])
    expect(changed(result('defineKit({ agents: {} })'), 'kitman.config.ts')).toContain(
      'export default defineKit({ extends: [acmeSentryTriage], agents: {} })\n'
    )
  })

  test('changes nothing a configuration already references', () => {
    const result = addConfigReference(
      {
        packageJson: '{ "dependencies": { "@acme/sentry-triage": "^2.0.0" } }',
        config: `import sentry from '@acme/sentry-triage'\n`
      },
      triage
    )

    expect(result.changes).toEqual([])
  })
})

describe('Marketplace references', () => {
  test('refuse an entry whose Loop export is not an identifier, naming the entry', () => {
    const decoded = Schema.decodeExit(MarketplaceReferences)([
      { ...triage, loops: [{ id: 'sentry-triage', export: 'sentry-triage' }] }
    ])

    expect(String(decoded)).toContain('export')
  })
})
