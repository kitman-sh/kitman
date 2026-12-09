import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { fittingSkills } from './skill-fits'

const checkout = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-fits-' })

    for (const [path, content] of Object.entries(files)) {
      yield* fs.makeDirectory(`${root}/${path}`.replace(/\/[^/]*$/u, ''), { recursive: true })
      yield* fs.writeFileString(`${root}/${path}`, content)
    }

    return root
  })

const fitting = (files: Record<string, string>, dependencies: Record<string, readonly string[]>, pathPrefix?: string) =>
  Effect.gen(function* () {
    const root = yield* checkout(files)

    return yield* fittingSkills(
      root,
      Object.entries(dependencies).map(([name, patterns]) => ({ name, appliesTo: { dependencies: [...patterns] } })),
      pathPrefix
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('fittingSkills', () => {
  it.effect('fits a pypi skill to a uv workspace that depends on Django, and to its members', () =>
    Effect.gen(function* () {
      const fits = yield* fitting(
        {
          'pyproject.toml': [
            '[project]',
            'name = "shop"',
            'dependencies = ["Django>=5.0", "psycopg[binary]~=3.1"]',
            '',
            '[tool.uv]',
            'dev-dependencies = ["pytest>=8"]',
            '',
            '[tool.uv.workspace]',
            'members = ["packages/*"]'
          ].join('\n'),
          'packages/worker/pyproject.toml': '[project]\nname = "worker"\ndependencies = ["celery"]\n'
        },
        {
          django: ['pypi:django'],
          psycopg: ['psycopg'],
          pytest: ['pypi:pytest'],
          celery: ['pypi:celery'],
          react: ['npm:react']
        }
      )

      expect(fits).toEqual(['django', 'psycopg', 'pytest', 'celery'])
    })
  )

  it.effect('fits a golang skill to a go.mod that requires gin, and leaves out indirect requirements', () =>
    Effect.gen(function* () {
      const fits = yield* fitting(
        {
          'go.mod': [
            'module example.com/api',
            '',
            'go 1.23',
            '',
            'require github.com/stretchr/testify v1.9.0',
            '',
            'require (',
            '\tgithub.com/gin-gonic/gin v1.10.0 // web',
            '\tgolang.org/x/net v0.30.0 // indirect',
            ')'
          ].join('\n')
        },
        {
          gin: ['golang:github.com/gin-gonic/*'],
          testify: ['github.com/stretchr/testify'],
          net: ['golang.org/x/*'],
          npmGin: ['npm:github.com/gin-gonic/*']
        }
      )

      expect(fits).toEqual(['gin', 'testify'])
    })
  )

  it.effect("fits a cargo skill to a Cargo workspace's dependencies, its members' and its renamed crates", () =>
    Effect.gen(function* () {
      const fits = yield* fitting(
        {
          'Cargo.toml': [
            '[workspace]',
            'members = ["crates/*"]',
            '',
            '[workspace.dependencies]',
            'tokio = { version = "1", features = ["full"] }'
          ].join('\n'),
          'crates/web/Cargo.toml': [
            '[package]',
            'name = "web"',
            '',
            '[dependencies]',
            'tokio = { workspace = true }',
            'http-client = { package = "reqwest", version = "0.12" }',
            '',
            '[dev-dependencies]',
            'insta = "1"',
            '',
            "[target.'cfg(unix)'.build-dependencies]",
            'cc = "1"'
          ].join('\n')
        },
        {
          tokio: ['cargo:tokio'],
          reqwest: ['cargo:reqwest'],
          insta: ['insta'],
          cc: ['cargo:cc'],
          pypiTokio: ['pypi:tokio']
        }
      )

      expect(fits).toEqual(['tokio', 'reqwest', 'insta', 'cc'])
    })
  )

  it.effect('reads Poetry, PEP 735 groups and requirements files, comparing names as PEP 503 does', () =>
    Effect.gen(function* () {
      const fits = yield* fitting(
        {
          'pyproject.toml': [
            '[dependency-groups]',
            'test = ["pytest-cov>=5", { include-group = "lint" }]',
            'lint = ["ruff"]',
            '',
            '[tool.poetry.dependencies]',
            'python = "^3.12"',
            'Flask_SQLAlchemy = "^3"',
            '',
            '[tool.poetry.group.docs.dependencies]',
            'mkdocs = "*"'
          ].join('\n'),
          'requirements-dev.txt': [
            '# tools',
            '-r requirements.txt',
            '--index-url https://pypi.example.test/simple',
            'Black[jupyter]==24.1 ; python_version >= "3.10"',
            'zope.interface @ https://example.test/zope.tar.gz'
          ].join('\n')
        },
        {
          cov: ['pypi:pytest-cov'],
          ruff: ['pypi:ruff'],
          sqlalchemy: ['pypi:flask-sqlalchemy'],
          mkdocs: ['mkdocs'],
          python: ['pypi:python'],
          black: ['pypi:black'],
          zope: ['pypi:Zope_Interface'],
          index: ['pypi:https*']
        }
      )

      expect(fits).toEqual(['cov', 'ruff', 'sqlalchemy', 'mkdocs', 'black', 'zope'])
    })
  )

  it.effect("fits a Go service under the RepoBinding's prefix by its own files and dependencies, not the root's", () =>
    Effect.gen(function* () {
      const root = yield* checkout({
        'package.json': '{ "devDependencies": { "typescript": "5.9.0" } }',
        'apps/web/package.json': '{ "dependencies": { "vue": "3.5.0" } }',
        'tsconfig.json': '{}',
        'services/api/go.mod': 'module example.com/api\n\nrequire github.com/gin-gonic/gin v1.10.0\n',
        'services/api/Dockerfile': 'FROM golang\n'
      })

      const skills = [
        { name: 'typescript', appliesTo: { dependencies: ['typescript'], files: ['tsconfig.json'] } },
        { name: 'vue', appliesTo: { dependencies: ['vue'] } },
        { name: 'gin', appliesTo: { dependencies: ['golang:github.com/gin-gonic/*'] } },
        { name: 'docker', appliesTo: { files: ['Dockerfile'] } }
      ]

      expect(yield* fittingSkills(root, skills, 'services/api')).toEqual(['gin', 'docker'])
      expect(yield* fittingSkills(root, skills)).toEqual(['typescript', 'vue', 'gin'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
