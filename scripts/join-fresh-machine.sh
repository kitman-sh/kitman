#!/bin/sh
# Joins a fresh machine to a real Kitman with the one command its web shows, and checks what that promises.
#   scripts/join-fresh-machine.sh [<command>]          in a new Debian VM with nested virtualisation, deleted afterwards
#   scripts/join-fresh-machine.sh --here [<command>]   on this machine, which must be wiped
# Without <command> it asks for it once the machine is ready, since a Pairing Code lasts 10 minutes. It ends in --vm:
#   curl -fsSL https://<your Kitman>/v1/pairing/install.sh | sh -s -- <pairing code> --vm
# A VM needs x86_64, KVM with nesting, qemu-system-x86_64, qemu-img, curl, ssh and 8 GiB of free memory. An arm64
# machine takes --here.
set -eu

release=https://cloud.debian.org/images/cloud/trixie/latest
image=debian-13-genericcloud-amd64.qcow2

fail() {
  echo "join-fresh-machine: $1" >&2
  exit 1
}

here=no
if [ "${1:-}" = --here ]; then
  here=yes
  shift
fi
[ $# -le 1 ] || fail 'give the command as one argument, in quotes'
command=${1:-}

work=$(mktemp -d)
machine=
cleanup() {
  [ -z "$machine" ] || kill "$machine" 2>/dev/null || true
  [ -z "$machine" ] || wait "$machine" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

if [ "$here" = yes ]; then
  on() { bash -lc "$1"; }
else
  [ "$(uname -m)" = x86_64 ] || fail 'a VM needs an x86_64 machine; use --here on a wiped one'
  for tool in qemu-system-x86_64 qemu-img curl ssh ssh-keygen sha512sum; do
    command -v "$tool" >/dev/null || fail "$tool is missing"
  done
  grep -qs '^[1Y]' /sys/module/kvm_intel/parameters/nested /sys/module/kvm_amd/parameters/nested ||
    fail 'KVM does not nest VMs on this machine'

  cache=${XDG_CACHE_HOME:-$HOME/.cache}/kitman-fresh-machine
  mkdir -p "$cache"
  sum=$(curl -fsSL "$release/SHA512SUMS" | sed -n "s/ *$image\$//p")
  [ -n "$sum" ] || fail "$release names no $image"
  if ! echo "$sum  $cache/$image" | sha512sum --check --status 2>/dev/null; then
    echo "Downloading $image"
    curl -fSL -o "$cache/$image.download" "$release/$image"
    echo "$sum  $cache/$image.download" | sha512sum --check --status || fail "$image does not match its sha512"
    mv "$cache/$image.download" "$cache/$image"
  fi

  qemu-img create -q -f qcow2 -F qcow2 -b "$cache/$image" "$work/disk.qcow2" 40G
  ssh-keygen -q -t ed25519 -N '' -f "$work/key"
  mkdir "$work/seed"
  echo 'instance-id: fresh' >"$work/seed/meta-data"
  # The group is what an owner gives once to a user who may start VMs.
  cat >"$work/seed/user-data" <<EOF
#cloud-config
users:
  - name: ada
    shell: /bin/bash
    groups: [kvm]
    ssh_authorized_keys: ['$(cat "$work/key.pub")']
EOF

  port=$((20000 + $$ % 20000))
  qemu-system-x86_64 -machine q35,accel=kvm -cpu host -smp 4 -m 8G -display none -serial "file:$work/console" \
    -drive "file=$work/disk.qcow2,if=virtio" \
    -drive "driver=vvfat,dir=$work/seed,label=cidata,read-only=on,if=virtio" \
    -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:$port-:22" &
  machine=$!

  on() {
    ssh -q -i "$work/key" -p "$port" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 \
      ada@127.0.0.1 "$1" </dev/null
  }

  echo 'Starting a fresh Debian VM'
  tries=0
  until on 'cloud-init status --wait >/dev/null; [ $? -ne 1 ]'; do
    kill -0 "$machine" 2>/dev/null || fail 'the VM ended before it was ready'
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { tail -n 40 "$work/console" >&2; fail 'the VM was not ready in time'; }
    sleep 3
  done
fi

on '[ -r /dev/kvm ] && [ -w /dev/kvm ]' || fail 'this user may not open /dev/kvm on that machine'
for tool in docker herdr-core bwrap bun claude kitman; do
  ! on "command -v $tool >/dev/null" || fail "$tool is on that machine, so it is not a fresh one"
done

if [ -z "$command" ]; then
  echo 'The machine is ready. Paste the command that the web shows for it, ending in --vm:'
  read -r command
fi
case "$command" in
  *' --vm'*) ;;
  *) fail 'the command does not have --vm' ;;
esac

on "$command" >"$work/output" 2>&1 || {
  cat "$work/output"
  on "journalctl --user --unit 'kitman-*' --lines 40 --no-pager --output cat" || true
  fail 'the command failed'
}
cat "$work/output"

grep -q '^First check: passed in ' "$work/output" || fail 'the command printed no first check'
for service in engine egress runner; do
  on "systemctl --user --quiet is-active 'kitman-$service-*.service'" || fail "no Kitman $service service runs"
done
on '! ls -d "$HOME"/.kitman-kvm-* 2>/dev/null' || fail 'the Engine that checked KVM left its directory'
# The bracket keeps this from finding itself.
on '! pgrep -af "[.]kitman-kvm-"' || fail 'the Engine that checked KVM still runs'

echo 'A fresh machine joined: three services run, its first check passed, and nothing is left of the check of KVM.'
