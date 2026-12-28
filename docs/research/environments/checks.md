# Do checks in Environments give today's results, in at most 1.3 times the time?

Not known. **No valid run has been recorded yet.** The machine it was tried on was never quiet enough for a valid sample.
Trials on it are no verdict. In the first ones `lint` failed in the VM; it passes there since every VM starts with
`vm.overcommit_memory=1`.

| Question                                             | Answer                                        |
| ---------------------------------------------------- | --------------------------------------------- |
| Is the total time in `vm` at most 1.3 times today's? | not known: no valid sample                    |
| Does every check give the same result?               | not known: `test` failed in both, differently |
| Is Bun the same in both setups?                      | yes, 1.5.0                                    |

## What was run

On 2026-12-26 and 2026-12-27, [`scripts/benchmark-environments.ts`](../../../scripts/benchmark-environments.ts) with smolvm
1.45.0 on Linux 7.3.6 x64, a Ryzen 9 3900X with 24 threads and 31 GiB. The checks were those of Kitman at `da4f5ced`. Each
had 3 workers, and in `vm` 4 processors and 5 GiB.

- **The command as it is** waited an hour for other work to end. It took one sample, `lint` in the sandbox, and refused it:
  other work kept 5.5 cores busy, and a valid sample allows 2.4. It was then stopped, so it gave no verdict.
- **Trials** ran in a copy of the script with that limit lifted, at load averages of 27 to 39 at their start.
- **Trials on 2026-12-28**, with the Egress and the memory setting VMs have since, ran `lint` and `migration-history` alone,
  again without that limit, at load averages of about 40.

## What the trials showed

Do not read a ratio from these times: other work took an unknown share of each. On 2026-12-26 and 2026-12-27:

| Check               | Samples, sandbox / vm | Result, sandbox / vm                      | Time, sandbox / vm       |
| ------------------- | --------------------- | ----------------------------------------- | ------------------------ |
| `lint`              | 3 / 3                 | passed / **failed**, each time            | 65.9 s / 2.5 s (median)  |
| `migration-history` | 3 / 3                 | passed / passed                           | 17.4 s / 15.1 s (median) |
| `typecheck`         | 1 / 1                 | passed / passed                           | 21.0 s / 27.5 s          |
| `test`              | 2 / 1                 | failed, 12 and 15 tests / failed, 9 tests | 869 s, 721 s / 896 s     |

On 2026-12-28:

| Check               | Samples, sandbox / vm | Result, sandbox / vm | Time, sandbox / vm (median) |
| ------------------- | --------------------- | -------------------- | --------------------------- |
| `lint`              | 3 / 3                 | passed / passed      | 50.9 s / 52.2 s             |
| `migration-history` | 3 / 3                 | passed / passed      | 18.2 s / 15.4 s             |

`test` failed in both setups in the first trials, and a different number of tests failed in the two samples of the
sandbox. Which of them fail from the load, from the sandbox or from the VM is not known. The names of those that failed in
the VM were not kept.

## `lint` in a VM

oxlint reserves far more memory than it uses. In a VM of 5 GiB without swap the kernel refused the reservation, and oxlint
panicked in its allocator within seconds:

| Where                                              | `lint` |
| -------------------------------------------------- | ------ |
| VM of 5 GiB, `vm.overcommit_memory=0`, as it began | failed |
| VM of 5 GiB, `vm.overcommit_memory=1`              | passes |
| VM of 8 GiB, `vm.overcommit_memory=0`              | passes |
| The same image in the machine's own Docker         | passes |

The Engine now sets it to 1 as each VM starts, so `lint` passes there.

## To record a valid run

Run the command as [the development guide](../../agents/development.md#environments-benchmark) describes, on a machine with
KVM and no other work, and replace this page's answers with its report:

```sh
bun scripts/benchmark-environments.ts
```

By the trials' times, three rounds of all four checks take about two hours. The Runner's own work counts as other work, so
stop it from starting more first.
