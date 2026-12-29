import { expect, setDefaultTimeout, test } from 'bun:test'

// Each test makes two git repositories and runs a deploy, over Bun's 5 s limit on a busy Runner.
setDefaultTimeout(60_000)

const script = `${import.meta.dir}/../.kitman/deploy`

/** A checkout tagged 0.14.0 with this repository's `.kitman/deploy`, and a deploy repository whose `deploy` is `$DEPLOYS`. */
const fixture = `
set -eu
export GIT_CONFIG_GLOBAL="$DIR/gitconfig" GIT_CONFIG_NOSYSTEM=1
printf '[user]\\n\\tname = test\\n\\temail = test@example.com\\n' >"$GIT_CONFIG_GLOBAL"
if [ "$CONFIGURED" = true ]; then git config --global kitman.deployRepo "file://$DIR/deployer"; fi

mkdir -p "$DIR/deployer" "$DIR/checkout/.kitman"
printf '#!/bin/sh\\n%s\\n' "$DEPLOYS" >"$DIR/deployer/deploy"
chmod +x "$DIR/deployer/deploy"
cp "$SCRIPT" "$DIR/checkout/.kitman/deploy"
if [ -n "$REPO" ]; then git config --global kitman.deployRepo "$REPO"; fi
for repo in deployer checkout; do
  git init --quiet "$DIR/$repo"
  git -C "$DIR/$repo" add .
  git -C "$DIR/$repo" commit --quiet -m fixture
done
git -C "$DIR/checkout" tag 0.14.0
git -C "$DIR/checkout" remote add origin "file://$DIR/checkout"
exec "$DIR/checkout/.kitman/deploy" 0.14.0 0.13.1
`

const run = (options: {
  readonly configured: boolean
  readonly deploys: string
  /** The deploy repository's URL in place of the fixture's own. */
  readonly repo?: string
  /** What stands in for `ssh`. */
  readonly ssh?: string
}) => {
  const dir = Bun.spawnSync(['mktemp', '-d']).stdout.toString().trim()

  try {
    const ran = Bun.spawnSync(['bash', '-c', fixture], {
      env: {
        ...Bun.env,
        DIR: dir,
        SCRIPT: script,
        CONFIGURED: String(options.configured),
        DEPLOYS: options.deploys,
        REPO: options.repo ?? '',
        ...(options.ssh === undefined ? undefined : { GIT_SSH_COMMAND: options.ssh })
      }
    })

    return { exitCode: ran.exitCode, last: ran.stdout.toString().trimEnd().split('\n').at(-1) }
  } finally {
    Bun.spawnSync(['rm', '-rf', dir])
  }
}

test('hands the tags to the configured repository and answers with its exit code and last line', () => {
  expect(run({ configured: true, deploys: 'echo "kitman-deploy: rolled_back $1 to $2"; exit 2' })).toEqual({
    exitCode: 2,
    last: 'kitman-deploy: rolled_back 0.14.0 to 0.13.1'
  })
})

test('fails before anything changes on a Runner that names no deploy repository', () => {
  expect(run({ configured: false, deploys: 'exit 0' })).toEqual({
    exitCode: 1,
    last: "kitman-deploy: failed this Runner's git config has no kitman.deployRepo"
  })
})

test("fails with git's reason when the SSH agent gives it no key", () => {
  const { exitCode, last } = run({
    configured: false,
    deploys: 'exit 0',
    repo: 'ssh://git@deploys.example/acme/deployer.git',
    ssh: 'echo "git@deploys.example: Permission denied (publickey)." >&2; exit 255;'
  })

  expect(exitCode).toBe(1)
  expect(last).toBe(
    'kitman-deploy: failed could not clone kitman.deployRepo: git@deploys.example: Permission denied (publickey). fatal: Could not read from remote repository.'
  )
})

test("names neither the repository's URL nor its credentials when git's reason holds them", () => {
  const { last } = run({
    configured: false,
    deploys: 'exit 0',
    repo: 'https://bot:hunter2@127.0.0.1:1/acme/deployer.git'
  })

  expect(last).toStartWith(
    "kitman-deploy: failed could not clone kitman.deployRepo: fatal: unable to access 'kitman.deployRepo/'"
  )
  expect(last).not.toContain('acme/deployer')
  expect(last).not.toContain('hunter2')
})
