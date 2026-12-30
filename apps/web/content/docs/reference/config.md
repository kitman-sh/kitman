---
title: kitman.config.ts
description: Tells Kitman how to check a repository, and what its agents may do in it.
---

# kitman.config.ts

Put it in the repository's root. You often don't need one: Kitman finds `lint`, `test` and `typecheck` by itself.

```ts [kitman.config.ts]
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: {
    types: 'bun run typecheck',
    test: 'bun run test'
  },
  commands: { setup: 'bun install' },
  surfaces: {
    web: {
      up: { command: 'bun run dev --port $PORT' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      paths: ['src/**']
    }
  },
  constraints: ['rule:protected_paths:db/released/**', 'Add no runtime dependency.'],
  network: ['github.com']
})
```

See what it resolves to:

```sh
kitman validate
```

## What goes in it

| Field          | What it does                                                            |
| -------------- | ----------------------------------------------------------------------- |
| `checks`       | What must pass before a change is reviewed                              |
| `commands`     | Named commands: `setup`, `build`, `after-merge`, `deploy`, and your own |
| `surfaces`     | What people see, such as a web app, and how to start it                 |
| `constraints`  | Rules every change here keeps                                           |
| `network`      | Hosts its agents and checks may reach                                   |
| `sandbox`      | Its image, its services, and whether agents may search the web          |
| `repositories` | Other repositories one command may read or push to                      |
| `signOff`      | Adds `Signed-off-by` to the commits Kitman makes                        |
| `extends`      | Other configs it builds on                                              |

## A check

A string is enough. An object can say more:

| Field       | What it does                                                                                                                        |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `command`   | What to run                                                                                                                         |
| `directory` | Where to run it                                                                                                                     |
| `affected`  | A shorter run: only what the change touches. Used in each round of a Build, and to land it where your forge requires its own checks |
| `tier`      | `inner` runs in every round, `gate` once before it lands                                                                            |
| `pipeline`  | This is the repository's pipeline, for a forge that runs none                                                                       |
| `secrets`   | The Secrets it gets as environment variables                                                                                        |

A `docker build` in a check that uses a Secret needs [one more line in its Dockerfile](/docs/runner-operations#docker-builds-that-need-a-secret).

## A Surface

Say how to start what people see, and Kitman can start it too:

| Field     | What it does                                                   |
| --------- | -------------------------------------------------------------- |
| `up`      | What starts it, and keeps running                              |
| `ports`   | Names for its ports; Kitman fills each with a free one         |
| `address` | Where it is once it runs                                       |
| `ready`   | Says when it's up; without one, that's when every port answers |
| `prepare` | Signs in or fills it with data, with the Secrets it names      |
| `capture` | Takes its picture                                              |
| `paths`   | The files that change it                                       |

Try it:

```sh
kitman surface up web
```

[The CLI guide](/docs/cli) has the rest.

## A database for tests

Each checkout gets a fresh Postgres, and the check finds it in `POSTGRES_URL`:

```ts
export default defineRepository({
  checks: { test: 'bun run test' },
  sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] }
})
```

The test an agent writes to reproduce a bug gets one too, when it names the check it is part of, such as `test`. It gets none of that check's Secrets. The database starts empty, so a script that runs one test has to migrate it first.

## A host on your private network

Kitman's virtual machines refuse every private address. List the one they need:

```ts
export default defineRepository({
  network: ['github.com', { host: 'db.internal', private: true }, { host: '10.0.0.4:5432', private: true }]
})
```

A name can leave its port out; an IP address can't. Ranges and wildcards are refused. For a service that speaks neither HTTP nor TLS, such as a database, list its IP address. It counts once your default branch has it, and only in the `vm` sandbox: `srt` and `docker` ignore it and say so. A block still wins.

## Who can change it

Anyone with a pull request, like the rest of your code. It counts once it's merged. An agent can't approve a change to it.
