# Can busy Environments share the processor by weight?

Yes, through each VM's own cgroup, without root and with the Engine as its service. On 4 processors, a VM of weight 300 got
61 to 68% beside one of weight 100. That is a clear preference, not the 75% the weights suggest. The weight has to be
written again after every resume, and after every Engine restart.

**`room-weight` (KIT-1424) builds the first way**: a processor weight on each VM's cgroup.

| Way                                       | Shares by weight? | In short                                                            |
| ----------------------------------------- | ----------------- | ------------------------------------------------------------------- |
| 1. A weight on each VM's cgroup           | **Yes**           | The heavier VM gets more, and either gets everything when alone     |
| 2. A lower priority for the VM's process  | **No**            | No effect in the service; it works only where VMs share a cgroup    |
| 3. The Engine's live limit on agents' VMs | **No**            | Works as a cap while a check runs, but wastes what the check leaves |

## What was run

Measured by hand on 2026-12-25 with smolvm 1.45.0, run without root as the unit `kitman runner engine install` writes, on
Linux 7.3.6 x64 with systemd 262 and a Ryzen 9 3900X. Every VM had 4 virtual processors, all busy unless said otherwise, and
all VMs shared the same 4 of the machine's 24 threads. Shares are of the processor time the VMs' cgroups used. The time is
the median for one fixed piece of work in each VM.

Read the numbers with these limits:

- **4 threads, not the whole machine.** The one try on all 24 gave no usable result.
- **A busy machine**, with a load average of 18 to 70 from other work, partly on the same threads.
- **One kernel, not a mainline one**: a distribution's, with the BORE scheduler patch on.
- Most figures are single windows. The scripts are not in the repository; [the suite case](#the-repeatable-test) repeats way 1.

## Two and three busy VMs

| Way, with the Engine as its service                       | Two busy VMs | Time for the work  | Three busy VMs       |
| --------------------------------------------------------- | ------------ | ------------------ | -------------------- |
| 1. Equal weights, as a control                            | 51.3 / 48.7% | 1,480 and 1,550 ms | not run              |
| 1. Weights 300 and 100, or 300, 100 and 100               | 64.0 / 36.0% | 1,140 and 2,100 ms | 51.8 / 24.6 / 23.6%¹ |
| 2. Nice 0 and 5, or 0, 5 and 5                            | 50.6 / 49.4% | 1,760 and 1,800 ms | 32.6 / 34.9 / 32.6%  |
| 3. Agents limited to a quarter, or a fifth each, of the 4 | 72.7 / 27.3% | 1,340 and 3,560 ms | 58.8 / 20.6 / 20.6%  |

¹ The work took 1,810, 3,340 and 3,800 ms. Exact weights would give 60, 20 and 20%. For ways 2 and 3 no times
with three VMs were kept.

Ways 2 and 3 have no weights, so nice 0 and an unlimited VM stood in for weight 300. Even nice 0 against 19 gave 47.0 / 53.0%.

**One busy and one idle**

- **Way 1**: the busy VM got 99.9%, about 3.9 of 4 processors, whichever of the two weights it had.
- **Way 2**: not run in the service, where it has no effect.
- **Way 3**: with the limit on and the check idle, the agent still got only 1.00 of 4. Lifting the limit took one call of
  33 ms, after which it had 3.88.

## What holds

| Way | After an Engine restart                                | After a pause and resume                               | In a container without root          |
| --- | ------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------ |
| 1   | No: back to 100, 49.0 / 51.0%. Set again: 68.0 / 32.0% | No: back to 100, 48.6 / 51.4%. Set again: 62.8 / 37.2% | Only if each VM gets its own cgroup  |
| 2   | Not run in the service                                 | Not run in the service                                 | Only if the VMs share one cgroup     |
| 3   | No: 50 / 50%                                           | Yes: 74.4 / 25.6% with nothing set again               | Only if each VM gets its own cgroup² |

² There the Engine accepted the limit. The shares it gives in a container were not measured.

- **Restart**: the VMs keep running in the same cgroups, but systemd 262 switches a delegated unit's controllers off before
  it starts the unit again, which resets what was set below it. A test unit without smolvm showed the same. By its source,
  systemd does this from version 261 on ([`service.c`][service]); [version 260][service-260] has no such call. No version
  but 262 was run. On an older one the Engine's own service does it as it stops, or it could not start again beside its VMs.
- **Resume**: it starts a new process in a new cgroup, which has weight 100.
- **Way 3 after a restart**: the Engine's API still reported the limit, while the kernel had none.

### In a container without root

Measured in Docker 29.10.1 with `debian:stable-slim`, all capabilities dropped, no new privileges, and the KVM device passed
in. It stands in for a pod; no real pod was tried.

| cgroup mount and first process | Way 1              | Way 2                          | Way 3           |
| ------------------------------ | ------------------ | ------------------------------ | --------------- |
| Read-only, Docker's default    | No: cannot write   | Yes: 60.3 / 39.7%              | No: answers 400 |
| Writable, smolvm first         | Yes: 69.7 / 30.3%  | No: 49.2 and 49.8% for nice 0  | Limit accepted  |
| Writable, a shell first        | No: no weight file | Yes: 59.0 and 60.8% for nice 0 | No: fails       |

- With a read-only mount, way 2 gave three VMs at nice 0, 5 and 5 shares of 54.8 / 21.9 / 23.2%, and a lone busy VM at nice 5
  got 99.8%. It held after an Engine restart (55.5 and 64.8% in two windows) but not after a resume (50 / 50%).
- Without root a priority cannot be raised again, so it would suit only a VM that stays an agent's for life.
- Restart and resume were not run with a writable mount.

## Why

- **Way 1 needs no change to the unit.** `Delegate=yes` in [`runner-engine.ts`](../../../apps/cli/src/runner-engine.ts) gives
  the cgroups below the unit to its user. smolvm puts each VM in one named `vm-<process id>` and sets its processor, memory
  and process limits, never `cpu.weight` ([`process.rs`][process]).
- **Why not 75%.** Plain busy loops without VMs showed the same: about 75% on one thread, and on four with one loop of each
  weight pinned to every thread, but 60 to 63% on four with the loops free to move. The likely reason is how load spreads over
  threads: the kernel only approximates a group's weight on each ([`fair.c`][fair]). That is not proven, and pinned VMs were
  not tried. Weights of 1000 and 100 gave a VM 82.4%, where exact would be 90.9%.
- **Way 2** has no effect because a priority only ranks threads within one cgroup ([`sched(7)`][sched]), and here each VM has
  its own.

## What `room-weight` has to get right

- Find the VM's cgroup from the process id the Engine reports, and write 300 for a check and 100 for an agent.
- Write it again after every start, resume and Engine restart.
- Read it back. `room-claim` should promise the processor more than once only where the weight could be written and read back,
  and once elsewhere, such as in a container with a read-only cgroup mount.

Two problems found on the way belong to other work:

- **An Engine restart also removes a running VM's other limits.** With systemd 262, `memory.max`, `memory.high`, `pids.max` and
  `cpu.max` all went to no limit. [ADR-0127](../../adr/0127-start-work-by-its-learned-size-and-the-room-a-runner-has.md) counts
  on the hard memory limit.
- **VMs may have starved a `background` Runner.** While a test Engine in a slice of normal weight kept about 20 of 24 threads busy, a
  Runner in its idle slice failed a heartbeat and lost its leases. That the idle slice was the cause is likely, not proven. The
  Engine a Runner installs is in the Runner's own slice, a different case, and no real Runner was measured in it.

## The repeatable test

`bun run test:environments` has the case "shares the processor between two busy Environments by the weights 300 and 100 of
their VMs' cgroups, set again after a restart of the Engine and a resume", in
[`environments-cpu-shares.test.ts`](../../../apps/cli/src/environments-cpu-shares.test.ts). It prints the shares of each window of 5 seconds. In the
full run of 2026-12-26, on the same versions, they were:

| Window                              | Weight 300 | Weight 100 |
| ----------------------------------- | ---------- | ---------- |
| Before, both at weight 100          | 50.3%      | 49.7%      |
| Weights set                         | 64.2%      | 35.8%      |
| After an Engine restart, set again  | 61.0%      | 39.0%      |
| After a pause and resume, set again | 64.8%      | 35.2%      |

The case expects more than 55% for the heavier VM in the last three. It also expects the weight to be back at 100 after the
resume and after the restart. Its Engine and VMs are held to 4 threads with `CPUAffinity=`, so that
they leave the rest to whatever else the machine runs. It takes about 40 seconds and needs KVM.

Ways 2 and 3, three VMs, one idle VM, the time for a piece of work and the container have no case.

## Not tested

- Every thread of a machine, a quiet machine, and a mainline kernel.
- systemd before 262.
- A real Kubernetes pod. Whether one gets a writable cgroup mount depends on its runtime and settings, which were not checked.
- arm64, and smolvm after 1.45.0.

[process]: https://github.com/smol-machines/smolvm/blob/v1.45.0/src/process.rs#L578-L640
[service]: https://github.com/systemd/systemd/blob/v261/src/core/service.c#L3392-L3396
[service-260]: https://github.com/systemd/systemd/blob/v260/src/core/service.c
[fair]: https://github.com/torvalds/linux/blob/v7.3/kernel/sched/fair.c
[sched]: https://man7.org/linux/man-pages/man7/sched.7.html
