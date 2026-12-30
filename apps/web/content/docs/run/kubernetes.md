---
title: Kubernetes
description: Runners in a cluster, each an ordinary pod with virtual machines of its own.
---

# Kubernetes

A Runner can live in a pod. It starts a virtual machine for each piece of work there, with no root, no privilege and nothing of the node's but its KVM device.

Each pod is a Runner of its own, with its own name and its own volume.

## What you need

- Nodes with `/dev/kvm`: real machines, or virtual ones with nested virtualisation. x86_64 or arm64.
- A storage class for the volumes, on fast disks. A Runner keeps virtual machines there.
- To be an admin of your Workspace, to make the Runners.

## Give pods the KVM device

A device plug-in does that, so the pod itself needs no privilege. Kitman's manifest uses the [generic device plug-in](https://github.com/squat/generic-device-plugin):

```sh
kubectl apply -f https://raw.githubusercontent.com/kitman-sh/kitman/master/deploy/kubernetes/kvm-device-plugin.yaml
```

Your nodes now have `devic.es/kvm`:

```sh
kubectl get nodes -o custom-columns='NODE:.metadata.name,KVM:.status.allocatable.devic\.es/kvm'
```

The plug-in itself is privileged, as the kubelet asks of each. Is there one for KVM in your cluster already? Use that, and put its resource's name in the next file.

## Fill in the manifest

```sh
curl -fsSLO https://raw.githubusercontent.com/kitman-sh/kitman/master/deploy/kubernetes/kitman-runner.yaml
```

Open it, and set:

| What                 | To                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `image`              | `ghcr.io/kitman-sh/runner:` and the version of your Kitman                                                                                             |
| `KITMAN_API_URL`     | The address of your Kitman's API                                                                                                                       |
| `supplementalGroups` | The number of the group that may open `/dev/kvm`. On a node, `stat -c '%a %g' /dev/kvm` prints its mode and that number. With mode `666`, leave it out |
| `resources`          | What the work of one Runner may use. Its virtual machines share it                                                                                     |
| `storage`            | Room for its virtual machines and their snapshots                                                                                                      |

Then apply it. No pod starts yet:

```sh
kubectl apply -f kitman-runner.yaml
kubectl -n kitman create secret generic kitman-pairing-codes
```

## Give agents a key

Checks need none. Agents need an API key:

```sh
kubectl -n kitman create secret generic kitman-agent-keys --from-literal=ANTHROPIC_API_KEY=<your key>
```

> [!WARNING]
> A Team uses API keys. A Claude subscription is one person's, so its login is only for a cluster of your own. Agents in virtual machines take no subscription login yet.

Agents also need a Kitman that is served over HTTPS.

## Add a Runner

Add them one at a time. A pairing code works once and for 10 minutes, so each pod gets its own just before it starts.

1. On the Runners page, choose **Shared Runner**, name it, and copy the code: the part that starts with `kp_`.

2. Store it under the pod's number. The first pod is `0`:

   ```sh
   kubectl -n kitman patch secret kitman-pairing-codes -p '{"stringData":{"0":"<code>"}}'
   ```

3. Start one more pod. For the first, that's `1` in all:

   ```sh
   kubectl -n kitman scale statefulset kitman-runner --replicas=1
   ```

4. Wait until it's ready. It starts a virtual machine, joins, and runs a first check in one:

   ```sh
   kubectl -n kitman wait pod/kitman-runner-0 --for=condition=Ready --timeout=15m
   ```

The next one is the same, with `1` for its number and `--replicas=2`.

The pod reads its code once. From then on it's that Runner, by what its volume holds. You can take the code out of the Secret:

```sh
kubectl -n kitman patch secret kitman-pairing-codes --type json -p '[{"op":"remove","path":"/data/0"}]'
```

## It isn't ready

Its log says why, and what to do:

```sh
kubectl -n kitman logs kitman-runner-0
```

| It says                           | What it means                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------- |
| There is no pairing code          | The Secret has nothing under the pod's number                                         |
| The code was already used         | Another pod or machine joined with it                                                 |
| The code has ended                | It's older than 10 minutes                                                            |
| The code is not one Kitman knows  | It isn't copied whole, or `KITMAN_API_URL` is another Kitman's                        |
| This user may not open `/dev/kvm` | `supplementalGroups` lacks the device's group. The code isn't used, so it still works |

For a code, make a new one and store it under the same number. Don't restart the pod: it reads the Secret every 10 seconds and joins by itself. Kubernetes may take a minute or so to show it the change.

A pod sends each code only once. It never tries one that Kitman refused again.

## When something stops

The Runner, the program that runs its virtual machines and the one that decides what they reach are separate. When one stops, the pod starts that one again, and the others go on.

Delete a pod, and its replacement is the same Runner. Delete its volume, and that Runner is gone for good: take it away on its page, and give the pod's number a new code.

## Update Runners

The StatefulSet uses `OnDelete`, so changing its image replaces no pod until that pod has drained and been deleted. Update one pod at a time, so the others keep taking work meanwhile.

1. Set the new image on the StatefulSet:

   ```sh
   kubectl -n kitman set image statefulset/kitman-runner runner=ghcr.io/kitman-sh/runner:<version>
   ```

2. Drain the Runner and delete its pod once it has stopped:

   ```sh
   kitman runner drain <runner> && kubectl -n kitman delete pod kitman-runner-0
   ```

The Runner stops taking new work, finishes the Runs in flight, ends its Environments, tells Kitman it stopped, and exits so the pod ends. `kubectl delete pod` starts the new pod from the new image on the same volume, with the same Runner identity and snapshots.

Pass `--no-wait` to `kitman runner drain` to start the drain and return at once. While it drains, the Runner shows as **Draining to update** on the Runners page and in `kitman runner show <runner>`.

After the drain finishes, the container exits with code `0`. Until you run `kubectl delete pod`, Kubernetes may restart it and show `CrashLoopBackOff`. Each restart exits with code `0` at once. The pod never becomes Ready and never claims new work.

Repeat step 2 for each remaining pod (`kitman-runner-1`, and so on).

## Fewer Runners

```sh
kubectl -n kitman scale statefulset kitman-runner --replicas=1
```

The last pods go first. Their volumes stay, so scaling up again brings the same Runners back.

## Why no runtime class

smolvm, which runs the virtual machines, has a runtime class for Kubernetes too. Kitman doesn't use it: it can't limit what a virtual machine reaches, and [Kitman always does](/docs/run/sandbox).
