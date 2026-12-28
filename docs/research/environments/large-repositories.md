# Can an Environment take a very large repository?

Yes, with limits. A new Environment was ready in 110 to 169 s for a repository with 6.5 GiB of history, and in 76 to 78 s
for one with 857,599 files. Started from a snapshot that the machine had already unpacked, it answered in 16 to 19 s and
10 to 12 s.

- **The faster way in is to copy `.git` alone and check out inside**, not to stream the whole checkout as `check-run` does.
  With many files it took about a third of the time, first `git status` included. With much history the two were about equal.
- **A later start from a snapshot stayed under 10 s up to 12 GiB of files, the largest size measured**, when the VM's file
  cache was emptied before saving. In the series that kept the cache and also used smolvm's `--lazy-disks`, starts passed
  10 s from 1 GiB on. Which of the two makes the difference is not proven.
- **The first start of a snapshot on a machine passed 10 s in every one of these measurements**, even for an empty VM, because
  it unpacks the snapshot.

| What limits it                | Where it shows                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Copying the history in        | 82 to 126 s of the 105 to 161 s for 6.5 GiB                                                                  |
| Writing the files             | 58 to 63 s of the 68 to 72 s for 857,599 files                                                               |
| Unpacking a snapshot          | 46 to 66 s of the first start from 8.9 GB, 21 to 24 s from 2.7 GB                                            |
| File entries on the VM's disk | 857,599 files use 85% of those of a 20 GiB disk, and only 6.0 GB of its space                                |
| Memory                        | Git's file cache fills the VM's 4 GiB in every case; in a clone inside, Git's processes use up to 2 GB of it |

## What was run

Measured on 2026-12-25 with smolvm 1.45.0 and [Kitman's own image](../../../docker/environment/Dockerfile), in VMs with 4
processors, 4 GiB of memory and a 20 GiB disk (24 GiB in the size series), on a Linux x64 machine with 24 threads and 32 GB.
Git was 2.47.3 in the VMs and 2.56.1 on the machine, whose kernel was Linux 7.3.6. These three were read a day later, from
the image that was measured and from the machine, which had neither been updated nor restarted since.

| Repository                                | Files   | History | Stands for   |
| ----------------------------------------- | ------- | ------- | ------------ |
| `torvalds/linux` at `a79543c10b20`        | 98,370  | 6.5 GiB | much history |
| `microsoft/winget-pkgs` at `83a87aa99f02` | 857,599 | 1.1 GiB | many files   |

Read the numbers with these limits:

- **A busy machine**, with a load average of 3 to 57 from other work. Single times are too high: compare them, and do not use
  them as limits.
- **Three rounds**, unless a table shows four. linux has four of the streamed checkout and three of the later start.
- Two more clones of linux inside failed after 16 s, most likely because the measuring script blocked its own way to the Git
  server. They are left out; the three in the table all finished.

## Bringing a checkout in

Seconds, each round. The rows of an Environment do not include its boot, which took 2 to 9 s.

| Way                                       | linux                     | winget-pkgs         |
| ----------------------------------------- | ------------------------- | ------------------- |
| **Whole checkout as one stream**          | 165.3, 183.2, 154.9, 99.5 | 109.4, 107.1, 127.6 |
| First `git status`                        | 8.7, 6.3, 8.2, 5.5        | 92.5, 92.1, 100.0   |
| Second `git status`                       | 0.3, 0.2, 0.3, 0.2        | 4.6, 3.9, 5.0       |
| **`.git` alone, then a checkout inside**  | 161.0, 157.3, 105.3       | 68.3, 68.2, 72.2    |
| of that, the copy                         | 126.2, 120.5, 82.0        | 10.3, 10.2, 9.6     |
| of that, the checkout                     | 34.8, 36.8, 23.3          | 58.0, 57.9, 62.6    |
| First `git status`                        | 0.4, 0.8, 0.3             | 4.6, 3.6, 3.2       |
| **A clone inside, from this machine**     | 504.1, 715.0, 906.6       | 171.4, 179.5, 172.2 |
| of that, the clone                        | 496.0, 702.1, 891.7       | 112.4, 102.3, 106.3 |
| of that, the checkout                     | 8.1, 12.9, 14.9           | 59.1, 77.2, 65.9    |
| Most memory of Git's processes, in MB     | 1,954, 1,989, 1,982       | 711, 711, 717       |
| First `git status`                        | 0.2, 0.4, 0.7             | 4.5, 3.8, 3.9       |
| **Today: a worktree on the machine**      | 31.0, 19.7, 27.3          | 234.8, 68.7, 45.3   |
| Most memory of Git, in MB                 | 877, 969, 949             | 789, 789, 790       |
| First `git status`                        | 0.3, 0.5, 1.6             | 45.1, 4.3, 3.5      |
| Second `git status`                       | 0.3, 0.3, 1.6             | 17.7, 3.7, 3.2      |
| **Today: a bare clone, as a check makes** | 21.8, 19.1, 27.4          | 2.7, 2.3, 1.8       |

- **With the first `git status` included**, winget-pkgs took 72 to 75 s by `.git` and 199 to 228 s by the stream. linux took
  106 to 161 s and 105 to 189 s.
- **Why the first status after a stream is slow** was not tested. Most likely Git reads every file again, because its index
  no longer matches the files the copy wrote.
- **The clone** came from a Git server on the same machine, so a clone from the internet would add its network.

## Snapshots

The snapshots are of the VMs with the streamed checkout, saved without emptying the VM's file cache. Seconds, each round.

| Step                                       | linux                      | winget-pkgs         |
| ------------------------------------------ | -------------------------- | ------------------- |
| **Save a snapshot**                        | 90.7, 81.6, 94.3, 57.0     | 42.7, 32.5, 32.2    |
| of that, the VM stands still               | 7.9, 4.6, 7.2, 6.0         | 4.3, 6.4, 5.3       |
| Its size, in MB                            | 8,958, 8,941, 8,935, 8,988 | 2,674, 2,654, 2,677 |
| **First start from it**                    | 76.9, 68.4, 53.1, 57.9     | 29.4, 27.7, 25.7    |
| of that, creating the VM, which unpacks it | 66.1, 55.0, 46.3, 50.8     | 24.5, 24.1, 21.3    |
| `git status` after it                      | 0.5, 0.6, 0.3, 1.1         | 7.2, 5.1, 4.4       |
| **Later start from it**                    | 15.6, 19.0, 17.4           | 10.5, 9.7, 11.9     |
| `git status` after it                      | 0.4, 0.7, 0.4              | 7.1, 4.5, 4.6       |
| **Today: save a warm base**                | 9.5, 34.8, 31.6            | 92.0, 67.2, 57.0    |
| **Today: start from a warm base**          | 8.3, 76.4, 16.7            | 75.9, 87.3, 64.0    |
| `git status` after it                      | 30.9, 80.7, 65.8           | 39.3, 45.2, 41.9    |

A start counts from the request to create the VM until its first command has answered. A warm base is a copy by reference of
a worktree, and a start from it includes making that a worktree of its own.

### The size where a start passes 10 s

VMs with files of a chosen size and no repository. Each was saved once and started four times: the first start, then three
later ones. Seconds, each start.

**Cache emptied before saving**, at a load of 22 to 46:

| Files in the VM | Snapshot, in MB | First start | Later starts    |
| --------------- | --------------- | ----------- | --------------- |
| None            | 695             | 22.7        | 7.9, 12.5, 12.0 |
| 2 GiB           | 2,884           | 24.7        | 8.5, 7.1, 7.6   |
| 6 GiB           | 6,961           | 36.7        | 6.2, 4.9, 5.3   |
| 12 GiB          | 13,191          | 58.8        | 5.7, 5.6, 6.3   |

**Cache kept, and smolvm's `--lazy-disks`**, at a load of 17 to 48:

| Files in the VM | Snapshot, in MB | First start | Later starts     |
| --------------- | --------------- | ----------- | ---------------- |
| None            | 759             | 19.9        | 9.6, 11.3, 11.3  |
| 0.5 GiB         | 1,811           | 20.9        | 7.4, 6.9, 8.0    |
| 1 GiB           | 2,853           | 24.1        | 10.2, 10.0, 10.8 |
| 2 GiB           | 4,929           | 42.5        | 13.7, 12.7, 12.8 |
| 4 GiB           | 8,326           | 39.9        | 12.5, 10.6, 8.8  |
| 8 GiB           | 12,441          | 71.4        | 19.1, 11.9, 15.1 |
| 12 GiB          | 16,567          | 110.0       | 21.2, 25.2, 17.5 |

- **With the cache emptied no size of files passed 10 s**, so where that limit lies beyond 12 GiB is not known. Only the empty
  VM did, at the highest load of that series, so load alone can do it.
- **With the cache kept and lazy disks the limit is about 1 GiB.** The two repositories, whose cache was kept without lazy
  disks, agree: winget-pkgs, at 2.7 GB, was on both sides of 10 s, and linux was over it.
- **What makes the difference is not proven**, as the series differ in both the cache and the disks.
- **The first start** was never under 10 s in either series. In the later [trial of the script](#repeating-it), at a load of 15
  to 28, it took 9 to 12 s for an empty VM and one with 0.25 GiB.

## Reading the change out

Twenty changed files and two new ones. Seconds, each round.

| Way                                        | linux         | winget-pkgs    |
| ------------------------------------------ | ------------- | -------------- |
| From an Environment, as a Git bundle       | 1.2, 1.4, 1.1 | 7.2, 5.2, 5.6  |
| From an Environment, as a tar of the files | 0.6, 0.7, 0.3 | 3.6, 3.0, 3.2  |
| Today: as a Git bundle, from the worktree  | 1.9, 1.6, 1.4 | 12.9, 7.8, 8.0 |

The bundles were 5 KB and 17 KB, the tars 150 KB and 60 KB.

## Disk and memory

| What                                                           | linux         | winget-pkgs   |
| -------------------------------------------------------------- | ------------- | ------------- |
| Used on the VM's disk                                          | 8.7 GB        | 6.0 GB        |
| File entries used, of 1.31 million on 20 GiB                   | not noted     | 1.11 million  |
| Today: a worktree, whose history the clone holds               | 1.8 GB        | 3.5 GB        |
| Today: most memory of Git, adding a worktree                   | 877 to 969 MB | 789 to 790 MB |
| Today: most memory of Git, attaching to a warm base            | 520 to 523 MB | 696 to 698 MB |
| Today: most memory of Git, first `git status` from a warm base | 63 to 64 MB   | 899 to 900 MB |
| Today: most memory of Git, making the bundle                   | 317 to 318 MB | 321 MB        |

- **A somewhat larger repository than winget-pkgs runs out of file entries** long before it runs out of space. The disk's size
  sets their number.
- The streamed copy, the snapshots and the copies by reference were also measured for memory, but only the program on the
  machine that started them, which says nothing about the VM.

## For the Tasks that follow

1. Bring a checkout in as `.git` and a checkout inside, not as a stream of all files.
2. Empty the VM's file cache before saving a snapshot, and leave `--lazy-disks` off: that series stayed under 10 s. To choose
   only one of the two, measure them apart first.
3. Unpack a snapshot on a machine before a Step needs it: the first start is always slow.
4. Give the disk enough file entries, not only space.

## Repeating it

```sh
bun scripts/measure-large-repository.ts https://github.com/torvalds/linux
```

[The script](../../../scripts/measure-large-repository.ts) takes the HTTPS URL of a public repository, or the directory of a
clone. It repeats every step above three times beside today's setup, then the size series, and prints a table of each round
with the disk, the memory and the load. It uses no login and an Engine of its own. It leaves behind the Engine's download,
and the build cache and base layers that Docker keeps of the image; it deletes all else it made. For a repository of either
size it takes hours and tens of GB; `--sizes none` leaves out the size series, and `--rounds` and `--disk-gib` set the rounds
and the size of the disk.

It was made from the scripts that measured the above, and was not run on the two repositories again. It was tried on
2026-12-26 with one round each: on `tj/commander.js` with sizes of 0 and 0.25 GiB, and on a generated repository of 300,000
small files without the size series, which took 5 minutes. The peak memory it gives for a command on the machine is never
less than its own, which was about 55 MB in the first trial and 137 MB in the second.

`bun run test:environments` has the case "brings a checkout into an Environment as its `.git` and a checkout inside, whole
and with a clean `git status`" in [`environments-image.test.ts`](../../../apps/cli/src/environments-image.test.ts). It uses a generated
repository of 2,003 files and the same commands as the script, and compares each file's content and kind, and which files are
programs, with the original. It measures no time. It needs KVM and Docker, and is skipped without them. Only
`bun run test:environments` records that it passed, not a Task's checks.

## Not tested

- A quiet machine.
- The cache and the lazy disks apart, and the two repositories with the cache emptied.
- More than 12 GiB of files.
- Partial and shallow clones, submodules and Git LFS.
- arm64, and smolvm after 1.45.0.
