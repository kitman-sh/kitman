import { describe, expect, it } from '@effect/vitest'
import { serviceEnvironment } from './runner-service-command'

const ofUnit = (...lines: readonly string[]) =>
  Object.fromEntries(serviceEnvironment('linux', ['[Service]', ...lines].join('\n'), '/home/me'))

describe('the environment a Runner service sets', () => {
  it.each([
    {
      says: 'a quoted value with a space',
      lines: ['Environment="KITMAN_HOME=/srv/my runner"'],
      home: '/srv/my runner'
    },
    { says: 'a quoted value alone', lines: ["Environment=A=1 KITMAN_HOME='/srv/my runner'"], home: '/srv/my runner' },
    { says: 'an escaped space', lines: ['Environment=KITMAN_HOME=/srv/my\\x20runner'], home: '/srv/my runner' },
    { says: 'the last of several', lines: ['Environment=KITMAN_HOME=/a', 'Environment=KITMAN_HOME=/b'], home: '/b' },
    { says: 'none before an empty one', lines: ['Environment=KITMAN_HOME=/a', 'Environment='], home: undefined },
    { says: 'none in a comment', lines: ['# Environment=KITMAN_HOME=/a'], home: undefined },
    { says: 'the specifiers', lines: ['Environment=KITMAN_HOME=%h/100%%'], home: '/home/me/100%' }
  ])('has $says', ({ lines, home }) => {
    expect(ofUnit(...lines).KITMAN_HOME).toBe(home)
  })

  it('has those of a launchd plist', () => {
    const plist =
      '<plist><dict><key>Label</key><string>x</string><key>EnvironmentVariables</key><dict><key>PATH</key><string>/bin</string><key>KITMAN_HOME</key><string>/Users/me/a &amp; b</string></dict></dict></plist>'

    expect(Object.fromEntries(serviceEnvironment('darwin', plist, '/Users/me'))).toEqual({
      PATH: '/bin',
      KITMAN_HOME: '/Users/me/a & b'
    })
  })
})
