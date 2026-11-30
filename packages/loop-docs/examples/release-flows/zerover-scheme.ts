// #region zerover-scheme
import * as Effect from 'effect/Effect'
import { loops } from '@kitman-sh/software-engineering'
import { defineLoop, semverTags, versionSchemeLayer, type VersionSchemeService } from '@kitman-sh/sdk/loop'

const zeroVer: VersionSchemeService = {
  name: 'zerover',
  versions: request =>
    Effect.map(semverTags.versions(request), read =>
      read?.next.minor === undefined ? read : { ...read, next: { ...read.next, major: read.next.minor } }
    )
}

export const release = defineLoop({ ...loops.release, provide: versionSchemeLayer(zeroVer) })
// #endregion
