import { describe, expect, it } from '@effect/vitest'
import { needsDocker } from './docker-command'

describe('whether a command needs Docker', () => {
  it.each([
    'docker ps',
    'docker-compose up',
    'cd app && CI=1 docker compose up',
    'A="b c" docker ps',
    'if docker info; then echo up; fi',
    'while ! docker ps; do sleep 1; done',
    'until docker info >/dev/null 2>&1; do sleep 1; done',
    'timeout 60 docker run image',
    'timeout -s KILL 1.5m docker run image',
    'sudo -u root env -u HOME A=1 docker ps',
    '/usr/bin/docker ps',
    'echo "$(docker ps -q)"',
    'echo `docker ps -q`',
    '(cd app; docker ps)',
    'up() { docker compose up; }; up',
    '2>/dev/null docker ps',
    'make \\\n  build\ndocker ps',
    'list | xargs -r docker rm'
  ])('does: %s', command => {
    expect(needsDocker(command)).toBe(true)
  })

  it.each([
    '',
    'echo docker',
    'echo $(date) docker',
    'echo "build; docker ps"',
    "echo 'build && docker ps'",
    'make image # then docker ps',
    'make >docker',
    'make 2> docker test',
    'cat docker/dev.Dockerfile',
    'for tool in docker podman; do echo "$tool"; done',
    'DOCKER=docker make',
    'docker-machine ls',
    'command -v docker && docker ps || echo skip',
    'if which docker >/dev/null; then docker ps; fi',
    "echo 'not closed",
    'echo $(not closed'
  ])('does not: %s', command => {
    expect(needsDocker(command)).toBe(false)
  })
})
