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
  ],
  [
    'java-maven',
    {
      title: 'Java with Maven',
      repository: 'https://github.com/murraco/spring-boot-jwt',
      commit: '1777455a50bd70c906f68620276230c8c3b66aac',
      steps: [
        {
          step: 'install',
          command:
            'mise use --global java@17.0.21.1+2 && ./mvnw --batch-mode --no-transfer-progress dependency:go-offline'
        },
        { step: 'test', command: './mvnw --batch-mode --no-transfer-progress test' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        "mise fetches every tool this project needs, so its image has to hold nothing more. The project's `mvnw` fetches Maven itself from `repo.maven.apache.org`.",
        '`dependency:go-offline` also asks the repositories that packages name in their own `pom.xml`, such as `repo.spring.io` and `maven.pkg.github.com`. It does without them, as all this project needs is on Maven Central.'
      ]
    }
  ],
  [
    'java-gradle',
    {
      title: 'Java with Gradle',
      repository: 'https://github.com/huseynovvusal/spring-blog-api',
      commit: '840d997872d5eeb9e60f1904fac6f11da8032822',
      steps: [
        { step: 'install', command: 'mise use --global java@24.0.2+12 && ./gradlew --no-daemon testClasses' },
        { step: 'test', command: './gradlew --no-daemon test' },
        { step: 'build', command: './gradlew --no-daemon bootJar && docker build .' }
      ],
      notes: [
        "mise fetches every tool this project needs, so its image has to hold nothing more. The project's `gradlew` asks `services.gradle.org` for Gradle, which sends it on to GitHub's releases.",
        '`plugins.gradle.org` sends some downloads on to `plugins-artifacts.gradle.org`. A project whose build names no plugin from there may need neither.'
      ]
    }
  ],
  [
    'dotnet',
    {
      title: '.NET',
      repository: 'https://github.com/sanjusss/aliyun-ddns',
      commit: 'a738b580fe6edab78c659d5cc9c19f7ddc2781f7',
      steps: [
        {
          step: 'install',
          command:
            'export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 && mise install && dotnet restore aliyun-ddns.sln --locked-mode'
        },
        {
          step: 'test',
          command: 'export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 && dotnet test aliyun-ddns.sln --no-restore'
        },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        "mise fetches .NET, but not the ICU library it needs for languages and cultures, which the image does not have: without it `dotnet` stops with `Couldn't find a valid ICU package installed on the system`. The commands set `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1`, with which .NET does without it.",
        "A project that needs cultures needs an image of its own that holds Debian's `libicu76`. Measured by hand on 2026-12-26: with that added to this image, all of its tests passed without the variable.",
        '`dc.services.visualstudio.com` gets the usage data of the `dotnet` command, which [`DOTNET_CLI_TELEMETRY_OPTOUT=1` turns off](https://learn.microsoft.com/en-us/dotnet/core/tools/telemetry).',
        "The refused names of DigiCert and Symantec are those of certificate authorities, and `ci.dot.net` is a second place .NET's install script looks. The steps pass without them."
      ]
    }
  ],
  [
    'php',
    {
      title: 'PHP with Composer',
      repository: 'https://github.com/JustSteveKing/kit',
      commit: '04fca8f44aa6317cc3533f0bf6edd2bbb94daf47',
      steps: [
        {
          step: 'install',
          command:
            'mise use --global conda:php@8.5.14 && curl -fsSLo ~/composer.phar https://getcomposer.org/download/2.11.4/composer.phar && cp .env.example .env && php ~/composer.phar install --no-interaction --no-progress && php artisan key:generate'
        },
        { step: 'test', command: 'php artisan test' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        "`mise use php` cannot install PHP here: it compiles PHP from source, and the image has neither `autoconf` nor a C compiler. mise fetches a compiled PHP from `conda.anaconda.org` instead, with the extensions this project needs. mise's list of tools has no Composer, so the install step fetches it from `getcomposer.org`.",
        "A project that does without `conda.anaconda.org` needs an image of its own that holds PHP with its extensions, and Composer. Measured by hand on 2026-12-27 with [another project](https://github.com/Grazulex/laravel-api-kit/tree/4f98344f94bbf30774f797428eb67cdd25205eba), for PHP 8.4: with Debian's `php-cli`, `php-curl`, `php-mbstring`, `php-xml`, `php-sqlite3`, `php-zip`, `unzip` and `composer` added to this image, all of its tests passed.",
        "mise can also fetch Composer from GitHub's releases, but then asks `api.github.com`, which takes only 60 requests an hour from an address without a login. That ran out while this was measured. Composer's own downloads from `api.github.com` did not count towards it.",
        '`repo.packagist.org` is not needed to install what `composer.lock` names. Measured by hand on 2026-12-27: `composer require` failed when it could not reach it, so a change that adds or updates a package needs it.',
        '`packagist.org` is told [which packages were installed](https://getcomposer.org/doc/05-repositories.md#notify-batch), and also answers which have known security holes. The steps pass without it.',
        '`deb.debian.org` is asked over plain HTTP, on port 80.'
      ]
    }
  ],
  [
    'rails',
    {
      title: 'Ruby on Rails',
      repository: 'https://github.com/royalpriest/helpdesk',
      commit: '0aa88a11d04567b244aefa0aea95a4f8a0859c4d',
      steps: [
        {
          step: 'install',
          command:
            'mise use --global conda:gcc@16.2.0 conda:binutils@2.46.1 conda:make@4.4.1 && mise install && bundle install'
        },
        { step: 'test', command: 'bin/rails db:test:prepare test' },
        { step: 'build', command: 'docker build .' }
      ],
      notes: [
        'mise fetches a compiled Ruby. Gems with C code, such as `puma` and `bootsnap`, need a C compiler and `make`, and the image has neither, so mise fetches those from `conda.anaconda.org`.',
        "A project that does without `conda.anaconda.org` needs an image of its own that holds Debian's `gcc`, `g++`, `make` and `libc6-dev`. Measured by hand on 2026-12-27: with those added to this image, all of its tests passed.",
        "Without `index.rubygems.org`, this project's Bundler does not fail but reads the index of every gem there is, and is not done in 20 minutes.",
        "The project's browser tests, which `bin/rails test` leaves out, were not run: they need Chrome.",
        'The project asks for Ruby `3.3`, so the version installed changes with time.',
        '`deb.debian.org` is asked over plain HTTP, on port 80.'
      ]
    }
  ],
  [
    'compose',
    {
      title: 'Docker Compose with Postgres and Redis',
      repository: 'https://github.com/nickjj/docker-rails-example',
      commit: 'a9ea6ed6a27c78168b9fb3d2e85609e69bc34262',
      steps: [
        { step: 'install', command: 'cp .env.example .env && docker compose pull postgres redis' },
        { step: 'build', command: 'docker compose build' },
        {
          step: 'test',
          command:
            "docker compose up --detach postgres redis && timeout 120 bash -c 'until docker compose exec -T postgres pg_isready --host localhost; do sleep 1; done' && docker compose run --rm --no-TTY --env RAILS_ENV=test js bash -c 'yarn build && yarn build:css && rails db:test:prepare test'"
        }
      ],
      notes: [
        'The image holds Docker Compose, so a project that runs its services with it needs nothing more of the image. The build comes before the test, which runs in a container of the project beside Postgres and Redis, and asks both.',
        "Postgres and Redis need only the three addresses of Docker Hub. The others are what this project's own image is built from: Debian, Node.js, Yarn and gems, as it is a Rails project.",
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
  ['repo.maven.apache.org', registries],
  ['repo1.maven.org', registries],
  ['mise-java.jdx.dev', toolchain],
  ['services.gradle.org', toolchain],
  [
    'plugins.gradle.org',
    {
      ...registries,
      uploads: {
        how: 'anyone with an account can publish a plugin',
        source: 'https://docs.gradle.org/current/userguide/publishing_gradle_plugins.html'
      }
    }
  ],
  ['plugins-artifacts.gradle.org', registries],
  [
    'api.nuget.org',
    {
      ...registries,
      countsUse: {
        how: 'the download counts of packages are made from its logs, with the client of each download',
        source:
          'https://github.com/NuGet/NuGetGallery/blob/e7340a6efd1b81e20fbd6d1406575009b6685d80/src/Stats.AzureCdnLogs.Common/PackageStatistics.cs'
      }
    }
  ],
  ['dot.net', toolchain],
  ['builds.dotnet.microsoft.com', toolchain],
  ['getcomposer.org', toolchain],
  ['repo.packagist.org', registries],
  ['codeload.github.com', github],
  [
    'rubygems.org',
    {
      ...registries,
      uploads: {
        how: 'anyone with an account can push a gem',
        source: 'https://guides.rubygems.org/publishing/'
      },
      countsUse: {
        how: 'the download counts of gems are made from its logs',
        source:
          'https://github.com/rubygems/rubygems.org/blob/44ea8e9a44e72d98790e63ab2b453308bd3317cd/app/jobs/fastly_log_processor.rb'
      }
    }
  ],
  ['index.rubygems.org', registries],
  ['deb.nodesource.com', toolchain],
  [
    'registry.yarnpkg.com',
    {
      ...registries,
      uploads: {
        how: "it is another name of npm's registry, where anyone with an account can publish a package",
        source: 'https://yarnpkg.com/getting-started/qa'
      }
    }
  ],
  ['dc.services.visualstudio.com', { class: 'usage data' }],
  ['packagist.org', { class: 'usage data' }],
  ['telemetry.nuxt.com', { class: 'usage data' }],
  ['bun.report', { class: 'usage data' }]
])

export const usageDataAddresses = [...knownAddresses].flatMap(([address, facts]) =>
  facts.class === 'usage data' ? [address] : []
)
