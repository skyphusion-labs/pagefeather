#!/bin/bash
# Install the pinned WASIX build inputs for Linux x86_64.
set -euo pipefail
root=${1:?usage: install-linux-toolchain.sh DIRECTORY}
mkdir -p "$root"
root=$(cd "$root" && pwd)
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT

install_archive() {
  local url=$1 checksum=$2 dest=$3 strip=${4:-0}
  mkdir -p "$dest"
  curl -q -fsSL --retry 3 "$url" -o "$archive"
  printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -
  tar -xzf "$archive" --strip-components="$strip" -C "$dest"
}

install_archive https://github.com/wasix-org/wasixcc/releases/download/v0.4.7/wasixcc-x86_64-unknown-linux-gnu.tar.gz \
  d39db81b6b76d9567e0f61955f390b8586d932ab683816989e23305f27099c2f "$root/bin"
"$root/bin/wasixccenv" install-executables "$root/bin"
install_archive https://github.com/wasix-org/llvm-project/releases/download/21.1.206/LLVM-Linux-x86_64-gnu.tar.gz \
  ab32cf976226dc9478c9cb8331fa877163ff34d78b190fb201d6eac92cb7dab0 "$root/llvm"
while read -r variant checksum; do
  install_archive "https://github.com/wasix-org/wasix-libc/releases/download/v2026-07-03.1/$variant.tar.gz" \
    "$checksum" "$root/sysroots/$variant" 2
done <<'SYSROOTS'
sysroot 32dfb61abd7dd5e84f3da67917ff8b2221e0b2aecfc53929a329f82b6db37a3c
sysroot-eh 8c54240afabda1106c19f284bdfff77f29932caa55f82756f87d01f69ffd50f4
sysroot-ehpic 54e00486bd0ab658009120c3980b967f96c95ec2ec10d23ba49261b9931927d0
sysroot-exnref-eh 12874e8ff2347ec57fd70954964689eb37ab7c0491b492c092d8dd19fbcc5b7e
sysroot-exnref-ehpic 54fe7996dd0f0807177a7e34460ffdd35622576a9252dc460faec2fe3c436bed
SYSROOTS
install_archive https://github.com/WebAssembly/binaryen/releases/download/version_132/binaryen-version_132-x86_64-linux.tar.gz \
  195ddc94f9bc89f45abdabb0b9eea86023d727ba90eac8b35b80f2544fc30572 "$root/binaryen" 1
install_archive https://github.com/wasmerio/wasmer/releases/download/v7.6.0/wasmer-linux-amd64.tar.gz \
  82f7efcd2af16a79498d2edde4ea1b6588440c88e7ec82560feea92f6fd5c417 "$root/wasmer"
