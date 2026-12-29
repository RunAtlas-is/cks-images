#!/usr/bin/env bash
# Check that every container image archive in a directory is whole and is the
# image its registry serves. A cluster node imports each archive at bootstrap
# and at an upgrade, and one that is cut short stops the node there.
#
# Usage: check-image-archives.sh DIR ARCH
#   DIR   directory of OCI archives (*.tar) written by `ctr image export`
#   ARCH  amd64 | arm64, the platform every archive has to carry
#
# For each archive: tar reads it to the end, the digest in its index equals the
# digest the registry serves for the image's name, and the manifest of
# linux/ARCH, its config and all its layers are present and hash to their names.
#
# Needs jq, skopeo, tar and sha256sum.

set -euo pipefail

dir="${1:?usage: check-image-archives.sh DIR ARCH}"
arch="${2:?usage: check-image-archives.sh DIR ARCH}"

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# Fails unless the archive holds the blob and its content hashes to its name.
blob() {
  local digest="$1" path
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "unsupported digest '${digest}'"; return 1; }
  path="$scratch/image/blobs/sha256/${digest#sha256:}"
  [[ -f "$path" ]] || { echo "blob ${digest} is missing"; return 1; }
  [[ "$(sha256sum < "$path")" == "${digest#sha256:} "* ]] || { echo "blob ${digest} does not match its digest"; return 1; }
}

check() {
  local archive="$1" index name digest served manifest wanted
  rm -rf "$scratch/image"
  mkdir "$scratch/image"
  tar -xf "$archive" -C "$scratch/image" 2>"$scratch/tar.err" \
    || { echo "tar cannot read it to the end: $(head -n 1 "$scratch/tar.err")"; return 1; }

  index="$scratch/image/index.json"
  [[ -f "$index" ]] || { echo "index.json is missing"; return 1; }
  [[ "$(jq '.manifests | length' "$index")" == 1 ]] || { echo "index.json does not name exactly one image"; return 1; }
  name="$(jq -r '.manifests[0].annotations["io.containerd.image.name"] // empty' "$index")"
  digest="$(jq -r '.manifests[0].digest' "$index")"
  [[ -n "$name" ]] || { echo "index.json does not name the image"; return 1; }

  served="$(skopeo inspect --retry-times 3 --raw "docker://${name}" 2>"$scratch/skopeo.err" | sha256sum)" \
    || { echo "the registry does not serve ${name}: $(tail -n 1 "$scratch/skopeo.err")"; return 1; }
  [[ "sha256:${served%% *}" == "$digest" ]] \
    || { echo "${name} is ${digest} here and sha256:${served%% *} in the registry"; return 1; }

  blob "$digest" || return 1
  manifest="$scratch/image/blobs/sha256/${digest#sha256:}"
  if jq -e 'has("manifests")' "$manifest" >/dev/null; then
    wanted="$(jq -r --arg arch "$arch" \
      '[.manifests[] | select(.platform.os == "linux" and .platform.architecture == $arch)][0].digest // empty' "$manifest")"
    [[ -n "$wanted" ]] || { echo "${name} has no linux/${arch} image"; return 1; }
    blob "$wanted" || return 1
    manifest="$scratch/image/blobs/sha256/${wanted#sha256:}"
  fi
  wanted="$(jq -r '.config.digest, .layers[].digest' "$manifest")" || { echo "the manifest of ${name} is unreadable"; return 1; }
  while read -r digest; do
    blob "$digest" || return 1
  done <<<"$wanted"
}

shopt -s nullglob
archives=("$dir"/*.tar)
if (( ${#archives[@]} == 0 )); then
  echo "!! No image archives in ${dir}" >&2
  exit 1
fi

failed=0
for archive in "${archives[@]}"; do
  if reason="$(check "$archive")"; then
    echo "ok   $(basename "$archive")"
  else
    echo "BAD  $(basename "$archive"): ${reason}" >&2
    failed=$((failed + 1))
  fi
done
if (( failed > 0 )); then
  echo "!! ${failed} of ${#archives[@]} image archives failed" >&2
  exit 1
fi
echo ">> ${#archives[@]} image archives are whole and match their registries"
