import { ImageDigest, PushedImage, pushedImagesMax } from '@kitman/core'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { VmId } from './policy'

/**
 * The images each VM pushed with a reference of their repository, the newest of them, each tag and digest
 * once. A restart forgets them.
 */
export const pushedImagesByVm = () => {
  const byVm = new Map<VmId, readonly PushedImage[]>()

  return {
    /** `manifest` is the tag or the digest it was pushed by; `digest` what its registry answered. */
    add: (
      vm: VmId,
      {
        host,
        repository,
        manifest,
        digest
      }: { readonly host: string; readonly repository: string; readonly manifest: string; readonly digest?: string }
    ) => {
      const byDigest = Schema.is(ImageDigest)(manifest)

      const image = Option.getOrUndefined(
        Schema.decodeUnknownOption(PushedImage)({
          host,
          repository,
          ...(byDigest ? undefined : { tag: manifest }),
          digest: digest ?? (byDigest ? manifest : undefined)
        })
      )

      if (image === undefined) return
      const isBeside = (other: PushedImage) => other.host === host && other.repository === repository
      const isSame = (other: PushedImage) => isBeside(other) && other.digest === image.digest
      const held = byVm.get(vm) ?? []

      if (image.tag === undefined && held.some(isSame)) return

      const others = held.filter(other =>
        other.tag === undefined ? !isSame(other) : !isBeside(other) || other.tag !== image.tag
      )

      byVm.set(vm, [...others, image].slice(-pushedImagesMax))
    },
    of: (vm: VmId): readonly PushedImage[] => byVm.get(vm) ?? [],
    forget: (vm: VmId) => void byVm.delete(vm)
  }
}

export type PushedImages = ReturnType<typeof pushedImagesByVm>
