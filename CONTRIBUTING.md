# Contributing

Thanks for helping. Open an issue before a large change, so we can agree on the approach before you spend time on it.

## Sign off your commits

Kitman uses the [Developer Certificate of Origin](https://developercertificate.org/). Sign off every commit with `git commit -s`, which adds a `Signed-off-by:` line certifying that you wrote the change or otherwise have the right to submit it under the project's [license](LICENSE.md). A pull request with an unsigned commit cannot be merged.

## Pull requests and CI

This repository is published from the one we work in, one sync at a time, so pull requests are not merged here. A maintainer applies an accepted pull request with your authorship and sign-off, and closes it with a link to the sync that carries it.

CI does not run on pull requests from forks, because a pull request's code would otherwise run on our runners. A maintainer reads your pull request first, then pushes its branch to this repository to run the checks. Before you open one, run them yourself:

```bash
bun install
bun run lint
bun run typecheck
POSTGRES_URL=postgres://kitman:kitman@localhost:5432/kitman bun run test
```

`docker compose up -d postgres` starts a database for the tests. They drop tables, so never point `POSTGRES_URL` at one you care about.

The [development guide](docs/agents/development.md) covers package boundaries, generated contracts and the formatter: format with `bun run format` (`bun fmt`), never prettier.

## Security issues

Report them privately, as [SECURITY.md](SECURITY.md) says, never in a public issue or pull request.
