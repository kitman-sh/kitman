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
if [ -n "$FAKE_GIT_CLONE" ]; then
  mkdir -p "$DIR/bin"
  cat >"$DIR/bin/git" <<EOF
#!/usr/bin/env bash
if [ "\\$1" = clone ]; then
  $FAKE_GIT_CLONE
fi
exec "$(command -v git)" "\\$@"
EOF
  chmod +x "$DIR/bin/git"
  export PATH="$DIR/bin:$PATH"
fi
exec "$DIR/checkout/.kitman/deploy" 0.14.0 0.13.1
`

const run = (options: {
  readonly configured: boolean
  readonly deploys: string
  /** The deploy repository's URL in place of the fixture's own. */
  readonly repo?: string
  /** What stands in for `ssh`. */
  readonly ssh?: string
  /** Shell body run when `git clone` is invoked. */
  readonly fakeGitClone?: string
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
        FAKE_GIT_CLONE: options.fakeGitClone ?? '',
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

test("fails with git's exit code and reason when the SSH agent gives it no key", () => {
  const { exitCode, last } = run({
    configured: false,
    deploys: 'exit 0',
    repo: 'ssh://git@deploys.example/acme/deployer.git',
    ssh: 'echo "git@deploys.example: Permission denied (publickey)." >&2; exit 255;'
  })

  expect(exitCode).toBe(1)
  expect(last).toBe(
    'kitman-deploy: failed could not clone kitman.deployRepo: git exited 128: [redacted]: Permission denied (publickey). fatal: Could not read from remote repository.'
  )
  expect(last).not.toContain('deploys.example')
  expect(last).not.toContain('acme/deployer')
  expect(last).not.toContain('@')
})

test("names neither the repository's URL nor its credentials when git's reason holds them", () => {
  const { exitCode, last } = run({
    configured: false,
    deploys: 'exit 0',
    repo: 'https://bot:hunter2@127.0.0.1:1/acme/deployer.git'
  })

  expect(exitCode).toBe(1)
  expect(last).toStartWith(
    "kitman-deploy: failed could not clone kitman.deployRepo: git exited 128: fatal: unable to access 'kitman.deployRepo/'"
  )
  expect(last).not.toContain('acme/deployer')
  expect(last).not.toContain('hunter2')
  expect(last).not.toContain('://')
  expect(last).not.toContain('@')
  expect(last).not.toContain('?')
})

test('redacts URL-like tokens fail-closed and keeps only error lines when present', () => {
  const { exitCode, last } = run({
    configured: false,
    deploys: 'exit 0',
    repo: 'https://bot:hunter2@127.0.0.1:1/acme/deployer.git?token=secret',
    fakeGitClone: [
      'echo "warning: redirecting to https://other:pw@evil.example/org/repo.git?token=warn" >&2',
      'echo "user@host.example: Permission denied (publickey)." >&2',
      'echo "error: failed query https://cdn.example/path?sig=abc and other@example.com" >&2',
      `echo "fatal: could not reach 'ssh://bot:tok@other.example/x.git'" >&2`,
      'exit 42'
    ].join('\n')
  })

  expect(exitCode).toBe(1)
  expect(last).toBe(
    "kitman-deploy: failed could not clone kitman.deployRepo: git exited 42: [redacted]: Permission denied (publickey). error: failed query [redacted] and [redacted] fatal: could not reach '[redacted]'"
  )

  for (const forbidden of [
    'evil.example',
    'other:pw',
    'token=warn',
    'user@host.example',
    'cdn.example',
    'sig=abc',
    'other@example.com',
    'bot:tok',
    'other.example',
    '://',
    '@',
    '?'
  ]) {
    expect(last).not.toContain(forbidden)
  }
})

test('reports git exit code without a trailing colon when git writes no reason', () => {
  const { exitCode, last } = run({
    configured: true,
    deploys: 'exit 0',
    fakeGitClone: 'exit 7'
  })

  expect(exitCode).toBe(1)
  expect(last).toBe('kitman-deploy: failed could not clone kitman.deployRepo: git exited 7')
})

test('redacts IPv6 URLs and tokens containing ;, ,, (), or " without leaking substrings', () => {
  const { exitCode, last } = run({
    configured: false,
    deploys: 'exit 0',
    repo: 'https://bot:hunter2@127.0.0.1:1/acme/deployer.git',
    fakeGitClone: [
      `echo "fatal: unable to connect to https://[2001:db8::1]:8443/org/secret.git" >&2`,
      `echo "fatal: unable to connect to ssh://bot:pw@[::1]:22/org/secret.git" >&2`,
      `echo "fatal: failed 'https://[fe80::1%eth0]/secret'" >&2`,
      `echo "error: bad https://cdn.example/path?a=1;b=secret and https://cdn.example/path?a=1,b=secret2" >&2`,
      `echo "error: bad 'https://h/o/r.git/?tok=sec;x=leak' and https://user:pa;secret3;pw@evil.example/repo.git" >&2`,
      `echo 'error: bad https://user:p(secret4)pw@evil.example/repo.git and https://evil.example/r?a="secret5"' >&2`,
      `echo 'fatal: wrapped ('"'"'https://evil.example/r?a=1'"'"'), and "https://evil.example/r?b=2":' >&2`,
      'exit 128'
    ].join('\n')
  })

  expect(exitCode).toBe(1)
  expect(last).toBe(
    `kitman-deploy: failed could not clone kitman.deployRepo: git exited 128: fatal: unable to connect to [redacted] fatal: unable to connect to [redacted] fatal: failed '[redacted]' error: bad [redacted] and [redacted] error: bad '[redacted]' and [redacted] error: bad [redacted] and [redacted] fatal: wrapped ('[redacted]'), and "[redacted]":`
  )

  for (const forbidden of [
    '2001:db8',
    '::1',
    'fe80',
    'org/secret',
    'secret',
    'leak',
    'evil.example',
    'cdn.example',
    '://',
    '@',
    '?'
  ]) {
    expect(last).not.toContain(forbidden)
  }
})

test('splits CR-separated progress lines and trims tab-only stderr', () => {
  const withCr = run({
    configured: true,
    deploys: 'exit 0',
    fakeGitClone: `printf "Cloning into 'repo'...\\rremote: Enumerating objects: 10\\rfatal: early EOF\\n" >&2; exit 128`
  })

  expect(withCr).toEqual({
    exitCode: 1,
    last: 'kitman-deploy: failed could not clone kitman.deployRepo: git exited 128: fatal: early EOF'
  })

  const tabOnly = run({
    configured: true,
    deploys: 'exit 0',
    fakeGitClone: `printf "   \\n\\t\\n" >&2; exit 9`
  })

  expect(tabOnly).toEqual({
    exitCode: 1,
    last: 'kitman-deploy: failed could not clone kitman.deployRepo: git exited 9'
  })
})
