import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

/** The pod this Runner runs in, as its manifest names it; undefined on a machine. */
export const runnerPodName = Config.String('KITMAN_POD_NAME').pipe(Config.option, Effect.map(Option.getOrUndefined))

/** What shows the log of the service `unit`. In a pod every service logs to the pod's. */
export const serviceLog = (unit: string) =>
  Effect.map(runnerPodName, pod =>
    pod === undefined ? `\`journalctl --user --unit ${unit}\`` : `\`kubectl logs ${pod}\` in the pod's namespace`
  )

/** What gives a pod access to KVM; undefined on a machine, where that depends on its device. */
export const podKvmFix = Effect.map(runnerPodName, pod =>
  pod === undefined
    ? undefined
    : "Check that the pod's node has /dev/kvm, that a device plug-in gives the pod that device through its resource limits, and that the pod's supplementalGroups holds the group of /dev/kvm on that node."
)
