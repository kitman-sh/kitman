import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import { bunPublish, publishTarballs } from './publish'

/** `bun src/publish-main.ts <tarball>...`: publishes each tarball whose version npm does not have yet. */
publishTarballs({
  tarballs: process.argv.slice(2),
  registry: process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org/',
  publish: bunPublish
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
