import { describe, expect, it } from 'bun:test'
import * as BunServices from '@effect/platform-bun/BunServices'
import { SetupArchive } from '@kitman/core/kit-setup'
import { buildKit } from '@kitman-sh/sdk/build'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { readdirSync } from 'node:fs'
import { fromKitSourceMirror } from './kit-source-mirror.test-support'

type Sources = {
  /** Lines the catalog entry's text, agent instructions and doNotDo gave its instructions. */
  readonly instructions: readonly string[]
  readonly skills?: Readonly<Record<string, readonly string[]>>
  /** The Kit's own skills, under the repository's license, so none is copied beside them. */
  readonly ownSkills?: readonly string[]
  readonly plugins?: Readonly<Record<string, string>>
  /** The skills that fit a checkout, by the rule each declares. */
  readonly appliesTo?: Readonly<Record<string, AppliesTo>>
}

type AppliesTo = { readonly dependencies?: readonly string[]; readonly files?: readonly string[] }

/** Each official Kit's instructions, and its skills and plugins by the license file the build copies beside them. */
const expected = {
  'software-engineering': {
    instructions: ['# Software Engineering'],
    ownSkills: ['onboard-repository', 'pm'],
    skills: {
      LICENSE: [
        'wayfinder',
        'ask-matt',
        'code-review',
        'codebase-design',
        'diagnosing-bugs',
        'domain-modeling',
        'grill-with-docs',
        'implement',
        'implement-spec',
        'improve-codebase-architecture',
        'pr',
        'prototype',
        'research',
        'retro',
        'setup-matt-pocock-skills',
        'tdd',
        'to-spec',
        'to-tickets',
        'triage',
        'wizard',
        'grill-me',
        'grilling',
        'handoff',
        'teach',
        'to-questionnaire',
        'wait-what',
        'writing-for-agents',
        'api-and-interface-design',
        'browser-testing-with-devtools',
        'ci-cd-and-automation',
        'code-review-and-quality',
        'code-simplification',
        'constraint-driven-development',
        'context-engineering',
        'deprecation-and-migration',
        'doubt-driven-development',
        'frontend-ui-engineering',
        'git-workflow-and-versioning',
        'idea-refine',
        'incremental-implementation',
        'observability-and-instrumentation',
        'performance-optimization',
        'security-and-hardening',
        'shipping-and-launch',
        'source-driven-development',
        'docster',
        'effect-ts',
        'postgres-drizzle',
        'database-deslop',
        'kubernetes-specialist',
        'gitlab-ci-patterns',
        'gitops-workflow',
        'terraform-style-guide',
        'connect-recommend',
        'connect-required-verification-information',
        'metronome',
        'stripe-apps',
        'stripe-best-practices',
        'stripe-directory',
        'stripe-docs',
        'stripe-pay',
        'stripe-projects',
        'upgrade-stripe'
      ],
      'LICENSE.md': ['improve', 'building-restate-services', 'nuxt', 'vue', 'nuxt-ui'],
      'LICENSE.txt': ['frontend-design']
    },
    appliesTo: {
      'effect-ts': { dependencies: ['effect', '@effect/*'] },
      'postgres-drizzle': { dependencies: ['drizzle-orm'] },
      'database-deslop': {
        dependencies: [
          'drizzle-orm',
          'drizzle-kit',
          'prisma',
          '@prisma/client',
          'kysely',
          'knex',
          'typeorm',
          'sequelize',
          '@mikro-orm/*',
          'reylo',
          'npm:pg',
          'npm:postgres',
          'mysql2',
          'better-sqlite3',
          '@libsql/client',
          '@supabase/supabase-js',
          '@planetscale/database',
          '@neondatabase/serverless',
          '@effect/sql-pg',
          '@effect/sql-mysql2',
          '@effect/sql-sqlite-*'
        ],
        files: ['**/drizzle.config.*', '**/prisma/schema.prisma']
      },
      'building-restate-services': { dependencies: ['@restatedev/*'] },
      vue: { dependencies: ['vue'] },
      nuxt: { dependencies: ['nuxt'] },
      'nuxt-ui': { dependencies: ['@nuxt/ui'] },
      'kubernetes-specialist': { files: ['**/Chart.yaml', '**/kustomization.yaml', 'k8s/**/*.yaml'] },
      'gitlab-ci-patterns': { files: ['.gitlab-ci.yml'] },
      'gitops-workflow': { files: ['**/flux-system/**', '**/argocd/**/*.yaml'] },
      'terraform-style-guide': { files: ['**/*.tf'] },
      'stripe-best-practices': { dependencies: ['stripe', '@stripe/*'] }
    }
  },
  'go-to-market': {
    instructions: ['# Go-to-Market'],
    skills: { LICENSE: ['copywriting', 'marketing-psychology', 'seo-audit'] }
  }
} satisfies Readonly<Record<string, Sources>>

const kitsDirectory = `${import.meta.dir}/../../../kits`

describe('each official Kit', () => {
  it('is a Kit in the repository for every Kit this test expects', () =>
    expect(readdirSync(kitsDirectory).toSorted()).toEqual(Object.keys(expected).toSorted()))

  it.each(Object.entries<Sources>(expected))(
    "%s builds at the release version with its sources, their licenses, its instructions and its skills' appliesTo",
    async (slug, { instructions: lines, skills = {}, ownSkills = [], plugins = {}, appliesTo = {} }) => {
      const built = await Effect.runPromise(
        buildKit(`${kitsDirectory}/${slug}`, { version: '1.2.3' }).pipe(
          fromKitSourceMirror,
          Effect.provide(BunServices.layer)
        )
      )

      const [own] = built.setupArchives

      if (own === undefined) throw new Error(`${slug} builds a setup archive`)

      const { setup, files } = Schema.decodeSync(Schema.fromJsonString(SetupArchive))(
        new TextDecoder().decode(own.archive)
      )

      const skillPaths = [
        ...Object.entries(skills).flatMap(([license, names]) =>
          names.flatMap(name => [`skills/${name}/SKILL.md`, `skills/${name}/${license}`])
        ),
        ...ownSkills.map(name => `skills/${name}/SKILL.md`)
      ]

      const pluginPaths = Object.entries(plugins).flatMap(([name, license]) => [
        `plugins/${name}/.claude-plugin/plugin.json`,
        `plugins/${name}/${license}`
      ])

      const instructions = files['instructions.md']

      expect(built.declarations.carried?.map(kit => [kit.name, kit.version])).toEqual([[`@kitman-sh/${slug}`, '1.2.3']])
      expect((setup.skills ?? []).map(skill => skill.name).toSorted()).toEqual(
        [...Object.values(skills).flat(), ...ownSkills].toSorted()
      )
      expect(
        Object.fromEntries(
          (setup.skills ?? []).flatMap(skill => (skill.appliesTo === undefined ? [] : [[skill.name, skill.appliesTo]]))
        )
      ).toEqual(appliesTo)
      expect((setup.plugins ?? []).map(plugin => plugin.name)).toEqual(Object.keys(plugins))
      expect(
        Object.keys(files)
          .filter(file => [...skillPaths, ...pluginPaths].includes(file))
          .toSorted()
      ).toEqual([...skillPaths, ...pluginPaths].toSorted())
      expect((instructions !== undefined && 'utf8' in instructions ? instructions.utf8 : '').split('\n')).toEqual(
        expect.arrayContaining([...lines])
      )
    },
    600_000
  )
})
