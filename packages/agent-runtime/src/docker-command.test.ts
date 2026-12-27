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
    'list | xargs -r docker rm',
    'ids | xargs -I {} docker rm {}',
    'ids | xargs -n 1 -P 4 docker rm',
    "cat >run.sh <<'EOF'\nmake\nEOF\ndocker ps",
    'cat <<EOF | docker build -\nFROM base\nEOF',
    'cat <<A <<-B; docker ps\na\nA\n\tb\n\tB',
    'cat <<<docker; docker ps',
    'echo $((1 << 2))\ndocker ps',
    'case $1 in up) docker compose up ;; esac',
    'case $1 in\n  up)\n    docker compose up\n    ;;\nesac'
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
    "cat >run.sh <<'EOF'\ndocker build .\nEOF\nmake",
    'cat <<-"END OF" >run.sh\n\tdocker build .\n\tEND OF\nmake',
    'cat <<A <<B\ndocker a\nA\ndocker b\nB',
    'cat <<EOF\ndocker ps',
    'cat <<<docker',
    'case $1 in\n  docker)\n    make ;;\n  podman | docker)\n    make ;;\nesac',
    'case $1 in docker) make ;; (docker) make ;; esac',
    'echo $(case $1 in\n docker) echo a ;;\nesac)',
    "echo 'not closed",
    'echo $(not closed'
  ])('does not: %s', command => {
    expect(needsDocker(command)).toBe(false)
  })
})
