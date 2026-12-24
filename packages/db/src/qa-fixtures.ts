import { v5 } from 'uuid'
import { toDate } from '@kitman/core/time'
import { MissionId, TaskId, TeamId, UserId, VisionId } from '@kitman/tasks/domain'

const namespace = v5('qa.kitman.test', v5.DNS)

export const id = (name: string) => v5(name, namespace)

export const workspaceId = id('QA Workspace')

export const owner = UserId.make(id('qa@kitman.test'))

export const member = UserId.make(id('qa-member@kitman.test'))

export const platform = TeamId.make(id('team/Platform'))

export const quiet = TeamId.make(id('team/Quiet'))

export const taskId = (number: number) => TaskId.make(id('PLAT-' + number))

export const missionId = (name: string) => MissionId.make(id('mission/' + name))

export const visionId = VisionId.make(id('vision/Faster discovery'))

/** The Mission the PM drives. */
export const activeMission = 'Speed up search'

export const runId = (name: string) => id('run/' + name)

export const runnerId = (name: string) => id('runner/' + name)

export const replicaId = (name: string) => id('runner/' + name + '/replica')

/** The Runners shown online, whose heartbeats the keep-alive renews; the offline ones must stay offline. */
export const onlineRunners = ['online', 'slowed', 'needs-attention'] as const

/** The Runner whose every slot the two running Builds hold. */
export const busyRunner = 'online'

export const runningBuilds = ['running', 'implementing'] as const

const leaseMillis = 120_000

/** The lease the busy Runner holds on a Work Unit, as its heartbeat at `now` leaves it. */
export const heldLease = (workUnitId: string, now: Date) => ({
  leaseOwnerId: runnerId(busyRunner),
  leaseRunnerReplicaId: replicaId(busyRunner),
  leaseId: id(workUnitId + '/lease'),
  fencingToken: '1',
  capacitySlot: 'qa',
  leaseExpiresAt: toDate(now.getTime() + leaseMillis),
  lastHeartbeatAt: now
})
