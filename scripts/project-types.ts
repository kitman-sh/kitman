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
  ],
  [
    'python-uv',
    {
      title: 'Python with uv',
      repository: 'https://github.com/angelospanag/fastapi-uv-starter',
      commit: '0defb771bdb9274f9284dcadff0e1eba720e36da',
      steps: [
        { step: 'install', command: 'mise install && uv sync --frozen' },
        { step: 'test', command: 'uv run pytest' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        'mise fetches every tool this project needs, so its image has to hold nothing more.',
        'mise asks `api.github.com` for what `mise-versions.jdx.dev` does not answer. It is not needed while the latter is on the list, and it takes only 60 requests an hour from an address without a login.',
        '`tuf-repo-cdn.sigstore.dev` holds the keys mise checks the signature of uv with. Without them it does not install uv.'
      ]
    }
  ],
  [
    'python-pip',
    {
      title: 'Python with pip and compiled packages',
      repository: 'https://github.com/glaucojrcarvalho/customer-churn-saas',
      commit: 'd162c62e944c274e391c7e02b55bf7c37c1c04ab',
      steps: [
        {
          step: 'install',
          command:
            'mise use --global python@3.11.14 && python -m venv .venv && .venv/bin/pip install -r requirements.txt'
        },
        { step: 'test', command: '.venv/bin/python -m pytest' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        'mise fetches every tool this project needs, so its image has to hold nothing more. Its compiled packages, such as numpy, pandas and scikit-learn, come as wheels.',
        "A package without a wheel needs a C compiler, which the image does not have. Measured by hand on 2026-12-26: `pip install --no-binary psutil psutil==7.0.0` failed, as there was no `cc`, and passed after `mise use --global conda:gcc@16.2.0`, which adds `conda.anaconda.org`. A project's own image can hold `gcc` instead.",
        'Where `tuf-repo-cdn.sigstore.dev` is refused, mise installs Python all the same, and warns that it could not check one of its signatures.',
        '`deb.debian.org` is asked over plain HTTP, on port 80.'
      ]
    }
  ],
  [
    'go',
    {
      title: 'Go',
      repository: 'https://github.com/basecamp/kamal-proxy',
      commit: '274d42aff96d69a81fcc924824b159904c5c312d',
      steps: [
        { step: 'install', command: 'mise use --global go@1.27.5 && go mod download' },
        { step: 'test', command: 'go test ./...' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        'mise fetches every tool this project needs, so its image has to hold nothing more. It has no C compiler, which only a project that uses cgo needs.',
        "`sum.golang.org` was not asked, as the project's `go.sum` holds every checksum. Measured by hand on 2026-12-26: without `go.sum`, `go mod download` failed when it could not reach `sum.golang.org`. A change that adds or updates a module needs it."
      ]
    }
  ],
  [
    'rust',
    {
      title: 'Rust',
      repository: 'https://github.com/brave/brave-search-cli',
      commit: '67e0b17f9d69b7ba4e0f42eedaa28025f836fe9b',
      steps: [
        {
          step: 'install',
          command: 'mise use --global conda:gcc@16.2.0 conda:binutils@2.46.1 && mise install && cargo fetch --locked'
        },
        { step: 'test', command: 'cargo test --locked' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        'Rust needs a C compiler to link, and the image has none: without one, `cargo test` says ``linker `cc` not found``. mise fetches one from `conda.anaconda.org`. `conda:gcc` alone links, but gives no `ar`, which a crate with C code such as `ring` needs, so `conda:binutils` is there too.',
        "mise fetches every tool this project needs. A project that does without `conda.anaconda.org` needs an image of its own that holds Debian's `gcc` and `libc6-dev`. Measured by hand on 2026-12-26: with those two added to this image, all of its tests passed.",
        "The project asks for Rust's `stable`, so the version installed changes with time.",
        '`deb.debian.org` is asked over plain HTTP, on port 80.'
      ]
    }
  ]
])

const registries = { class: 'registries and their file hosts' } as const

const images = { class: 'Docker Hub and other public image registries' } as const

const debian = { class: 'Debian and Ubuntu packages' } as const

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
  ['pypi.org', registries],
  [
    'files.pythonhosted.org',
    {
      ...registries,
      countsUse: {
        how: 'its download logs are published as a dataset, with the installer, system and country of each download',
        source: 'https://packaging.python.org/en/latest/guides/analyzing-pypi-package-downloads/'
      }
    }
  ],
  [
    'proxy.golang.org',
    {
      ...registries,
      countsUse: {
        how: 'it logs the IP address and details of each request, and keeps IP addresses for up to 30 days',
        source: 'https://proxy.golang.org/privacy'
      }
    }
  ],
  ['index.crates.io', registries],
  [
    'static.crates.io',
    {
      ...registries,
      countsUse: {
        how: 'the download counts of crates are made from its logs',
        source: 'https://blog.rust-lang.org/2024/03/11/crates-io-download-changes/'
      }
    }
  ],
  [
    'ghcr.io',
    {
      ...images,
      uploads: {
        how: 'anyone with an account can push an image',
        source:
          'https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry'
      }
    }
  ],
  ['pkg-containers.githubusercontent.com', images],
  ['deb.debian.org', debian],
  ['dl.google.com', toolchain],
  ['sh.rustup.rs', toolchain],
  ['static.rust-lang.org', toolchain],
  [
    'conda.anaconda.org',
    {
      ...toolchain,
      countsUse: {
        how: 'counts of the downloads of each package are published by the hour',
        source: 'https://github.com/anaconda/anaconda-package-data'
      }
    }
  ],
  ['tuf-repo-cdn.sigstore.dev', toolchain],
  ['telemetry.nuxt.com', { class: 'usage data' }],
  ['bun.report', { class: 'usage data' }]
])

export const usageDataAddresses = [...knownAddresses].flatMap(([address, facts]) =>
  facts.class === 'usage data' ? [address] : []
)
