/**
 * apps/web depends on utils, which needs kit, as the Release gate's checkout needed @nuxt/kit through
 * @nuxt/test-utils: Bun's isolated linker links kit only beside utils in node_modules/.bun. The postinstall removes
 * that link as the broken install left it.
 */
export const unlinkedWorkspace = (unlink: string, lockfileComment = '') => ({
  'package.json': `{"name":"demo","workspaces":["apps/*"],"scripts":{"postinstall":"${unlink}"}}`,
  'apps/web/package.json': '{"name":"web","dependencies":{"utils":"file:../../vendor/utils"}}',
  'vendor/utils/package.json':
    '{"name":"utils","version":"1.0.0","main":"index.js","dependencies":{"kit":"file:../kit"}}',
  'vendor/utils/index.js': "require('kit')",
  'vendor/kit/package.json': '{"name":"kit","version":"1.0.0","main":"index.js"}',
  'vendor/kit/index.js': '',
  'bun.lock': `{
  ${lockfileComment}
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "demo", },
    "apps/web": { "name": "web", "dependencies": { "utils": "file:../../vendor/utils", }, },
  },
  "packages": {
    "web": ["web@workspace:apps/web"],
    "web/utils": ["utils@file:vendor/utils", { "dependencies": { "kit": "file:../kit" } }],
    "web/utils/kit": ["kit@file:vendor/kit", {}],
  }
}
`
})

export const unlinkOnce =
  'test -e .unlinked-once || { touch .unlinked-once; rm node_modules/.bun/utils@*/node_modules/kit; }'

export const unlinkAlways = 'rm -f node_modules/.bun/utils@*/node_modules/kit'

export const resolvesKit = { name: 'resolves', command: `cd apps/web && bun -e "require('utils')"` }
