import type { AddressFacts, StepName } from './project-type-table'

export type ProjectType = {
  readonly title: string
  readonly repository: string
  readonly commit: string
  /** Run in the project's directory by `bash`, in this order. Leave out `build` for a project without a Dockerfile. */
  readonly steps: readonly { readonly step: StepName; readonly command: string }[]
  /** What a reader of the page has to know beside the results. */
  readonly notes: readonly string[]
}

/** The projects that stand for each type, by the name of the type's file. */
export const projectTypes: ReadonlyMap<string, ProjectType> = new Map([
  [
    'node-npm',
    {
      title: 'Node with npm',
      repository: 'https://github.com/anvilnine/artifacts',
      commit: '2ace81e639cb207bf36fe92bed1b20c8e87eaf04',
      steps: [
        { step: 'install', command: 'mise use --global node@22.24.0 && npm ci' },
        { step: 'test', command: 'npm test' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: []
    }
  ],
  [
    'node-pnpm',
    {
      title: 'Node with pnpm',
      repository: 'https://github.com/edwinhern/express-typescript',
      commit: '983fa0413659cd921c5754b00f7817903eb91364',
      steps: [
        { step: 'install', command: 'mise install && pnpm install --frozen-lockfile' },
        { step: 'test', command: 'pnpm test' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: []
    }
  ],
  [
    'bun',
    {
      title: 'Bun',
      repository: 'https://github.com/BlackHole1/Mewte',
      commit: '276d27b9cd9b3c6e25ca877c5ba50795cb911a74',
      steps: [
        { step: 'install', command: 'mise use --global bun@1.4.2 && bun install --frozen-lockfile' },
        { step: 'test', command: 'bun run test' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: []
    }
  ],
  [
    'nuxt-playwright',
    {
      title: 'Nuxt with browser tests (Playwright)',
      repository: 'https://github.com/mohammedwahba2/nuxt-playwright',
      commit: '50914306237df7a49806e7f81d44f99619ba98ad',
      steps: [
        { step: 'install', command: 'mise use --global node@22.24.0 && npm ci' },
        {
          step: 'test',
          command:
            'docker run --rm --ipc=host --volume "$PWD:/work" --workdir /work mcr.microsoft.com/playwright:v1.60.0-noble npm test'
        },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        "The test runs in Playwright's own container, on the Docker in the VM, with all four of the project's browser settings: Chromium, Firefox, WebKit and a mobile Chromium.",
        'Without that container the test cannot pass in this image. Measured by hand on 2026-12-26 with Chromium alone, installed by `npx playwright install chromium`: its 7 browser tests failed, as the image lacks 19 shared libraries the browser needs, the first being `libglib-2.0.so.0`, and nothing was refused. `npx playwright install-deps chromium` cannot add them: `sudo: a password is required`.',
        'That install failed without `cdn.playwright.dev` (toolchain downloads) and without `storage.googleapis.com` (toolchain downloads, **takes uploads**: [anyone with an account can upload to a bucket](https://cloud.google.com/storage/docs/uploading-objects)), so installing browsers in the VM would add both. They are not in the table, as the container needs neither.'
      ]
    }
  ]
])

const registries = { class: 'registries and their file hosts' } as const

const images = { class: 'Docker Hub and other public image registries' } as const

const github = { class: 'GitHub downloads' } as const

const toolchain = { class: 'toolchain downloads' } as const

/** Every address a project here was seen to ask for. A new one gets its class here before it can be on a list. */
export const knownAddresses: ReadonlyMap<string, AddressFacts> = new Map<string, AddressFacts>([
  [
    'registry.npmjs.org',
    {
      ...registries,
      uploads: {
        how: 'anyone with an account can publish a package',
        source: 'https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages'
      }
    }
  ],
  [
    'registry-1.docker.io',
    {
      ...images,
      uploads: {
        how: 'anyone with an account can push an image',
        source: 'https://docs.docker.com/docker-hub/repos/manage/hub-images/push/'
      }
    }
  ],
  ['auth.docker.io', images],
  ['production.cloudfront.docker.com', images],
  ['mcr.microsoft.com', images],
  [
    '*.data.mcr.microsoft.com',
    {
      ...images,
      wildcard:
        'the image layers come from a host per region, and [Microsoft asks for the wildcard](https://github.com/microsoft/ContainerRegistry/blob/eb98065e3b860d9cc87c6ab8613fc13662d07557/docs/client-firewall-rules.md)'
    }
  ],
  [
    'github.com',
    {
      ...github,
      uploads: {
        how: 'anyone with an account can push to a repository',
        source: 'https://docs.github.com/en/get-started/using-git/pushing-commits-to-a-remote-repository'
      }
    }
  ],
  [
    'api.github.com',
    {
      ...github,
      uploads: {
        how: 'anyone with an account can write files, gists and issues',
        source: 'https://docs.github.com/en/rest/gists/gists'
      }
    }
  ],
  ['release-assets.githubusercontent.com', github],
  ['nodejs.org', toolchain],
  ['cdn.playwright.dev', toolchain],
  ['playwright.download.prss.microsoft.com', toolchain],
  [
    'storage.googleapis.com',
    {
      ...toolchain,
      uploads: {
        how: 'anyone with an account can upload to a bucket',
        source: 'https://cloud.google.com/storage/docs/uploading-objects'
      }
    }
  ],
  [
    'mise-versions.jdx.dev',
    {
      ...toolchain,
      countsUse: {
        how: 'it logs the IP address, path and User-Agent of each request for up to 35 days, and makes usage counts of them',
        source: 'https://github.com/jdx/mise/blob/v2026.12.17/settings.toml#L5627-L5632'
      }
    }
  ],
  ['telemetry.nuxt.com', { class: 'usage data' }],
  ['bun.report', { class: 'usage data' }]
])

export const usageDataAddresses = [...knownAddresses].flatMap(([address, facts]) =>
  facts.class === 'usage data' ? [address] : []
)
