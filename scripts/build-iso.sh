#!/usr/bin/env bash
# Build a CloudStack Kubernetes Service (CKS) binaries ISO and optionally
# upload it to an S3-compatible bucket.
#
# Wraps upstream create-kubernetes-binaries-iso.sh from apache/cloudstack.
# The ISO layout is an interface consumed by the CloudStack release that
# deploys it: the release's node bootstrap applies specific files from the
# mounted ISO (dashboard.yaml, network.yaml, ...), so the build script must
# come from that release's tag, not from an arbitrary newer commit. The
# script is therefore fetched at the CLOUDSTACK_VERSION release tag, and the
# produced ISO name carries the CloudStack major.minor as a format marker
# (e.g. -cs4.22-) so artifacts for different release contracts can coexist.
#
# Required env:
#   K8S_VERSION           e.g. 1.33.1 (no leading v)
#   CNI_VERSION           e.g. 1.9.1
#   CRICTL_VERSION        e.g. 1.36.0
#   CNI_YAML_URL          e.g. Calico manifest URL
#   CLOUDSTACK_VERSION    deployed CloudStack release, e.g. 4.22.1.0
#
# Optional env:
#   ARCH                  amd64 (default) | arm64
#   ETCD_VERSION          e.g. 3.5.15 (optional; 4.21+)
#   OUTPUT_DIR            defaults to ./output
#   S3_BUCKET             upload target; skip upload if unset
#   S3_ENDPOINT_URL       e.g. https://s3.example.com
#   S3_PREFIX             key prefix inside bucket (default: cks/)
#   GPG_PASSPHRASE        optional passphrase for SIGNING_KEY in CI
#   UPSTREAM_REF          override the fetched apache/cloudstack ref; defaults
#                         to the CLOUDSTACK_VERSION release tag
#   UPSTREAM_SHA256       SHA-256 of the fetched upstream script; defaults to
#                         the digest recorded below for CLOUDSTACK_VERSION
#   CCM_IMAGE             cloud controller manager image the ISO deploys, by
#                         digest (<repository>@sha256:<64 hex>); unset keeps
#                         the upstream manifest and its v1.2.0 image
#   CCM_SOURCE_COMMIT     apache/cloudstack-kubernetes-provider commit whose
#                         deployment.yaml carries CCM_IMAGE; required with it
#   ISO_REVISIONS         rebuilds of single Kubernetes versions, as
#                         <version>=<revision> separated by spaces, e.g.
#                         "1.36.8=2"; the ISO name carries -r<revision>

set -euo pipefail

: "${K8S_VERSION:?K8S_VERSION is required}"
: "${CNI_VERSION:?CNI_VERSION is required}"
: "${CRICTL_VERSION:?CRICTL_VERSION is required}"
: "${CNI_YAML_URL:?CNI_YAML_URL is required}"
: "${CLOUDSTACK_VERSION:?CLOUDSTACK_VERSION is required}"

ARCH="${ARCH:-amd64}"
OUTPUT_DIR="${OUTPUT_DIR:-./output}"
S3_PREFIX="${S3_PREFIX:-cks/}"
UPSTREAM_REF="${UPSTREAM_REF:-refs/tags/${CLOUDSTACK_VERSION}}"
UPSTREAM_URL="https://raw.githubusercontent.com/apache/cloudstack/${UPSTREAM_REF}/scripts/util/create-kubernetes-binaries-iso.sh"
# SHA-256 of the upstream script at each CloudStack release tag. A release
# missing here fails the build: review the script at the new tag, then add
# its digest. A different UPSTREAM_REF needs UPSTREAM_SHA256 set with it.
declare -A UPSTREAM_SHA256_BY_VERSION=(
  [4.22.1.0]=b03d0aa5b7026972d143d161e5faaff7752604e9c461db534eed19217bc6a4a1
)
UPSTREAM_SHA256="${UPSTREAM_SHA256:-${UPSTREAM_SHA256_BY_VERSION[${CLOUDSTACK_VERSION}]:-}}"
if [[ ! "${UPSTREAM_SHA256}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "!! No SHA-256 recorded for the upstream script at CloudStack ${CLOUDSTACK_VERSION}" >&2
  exit 1
fi
# Format marker: the CloudStack major.minor whose contract this ISO satisfies.
CS_FORMAT="$(cut -d. -f1-2 <<<"${CLOUDSTACK_VERSION}")"

# CCM marker: an ISO that deploys a pinned cloud controller manager carries
# the first 12 hex digits of its image digest, so a changed controller yields a
# new artifact URL for the same Kubernetes version instead of overwriting one
# that CloudStack may already have registered. index/build.ts and the
# workflow's object key derive the same marker.
CCM_MARKER=""
if [[ -n "${CCM_IMAGE:-}" ]]; then
  if [[ ! "${CCM_IMAGE}" =~ ^[a-z0-9./_-]+@sha256:([0-9a-f]{64})$ ]]; then
    echo "!! CCM_IMAGE must be <repository>@sha256:<digest>, got ${CCM_IMAGE}" >&2
    exit 1
  fi
  CCM_DIGEST="${BASH_REMATCH[1]}"
  CCM_MARKER="-ccm${CCM_DIGEST:0:12}"
  if [[ ! "${CCM_SOURCE_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "!! CCM_SOURCE_COMMIT must be a full commit hash when CCM_IMAGE is set" >&2
    exit 1
  fi
fi
# Calico marker: the Calico release of CNI_YAML_URL, so a changed Calico pin
# yields a new artifact URL that the daily build makes and the CloudStack sync
# registers, instead of matching the object already built for this Kubernetes
# version. The workflow's object key derives the same marker.
if [[ ! "${CNI_YAML_URL}" =~ /calico/v([0-9]+\.[0-9]+\.[0-9]+)/ ]]; then
  echo "!! CNI_YAML_URL must name a Calico release (/calico/v<x.y.z>/), got ${CNI_YAML_URL}" >&2
  exit 1
fi
CALICO_VERSION="${BASH_REMATCH[1]}"
# Revision marker: a published ISO never changes, because CloudStack registers
# its URL with its checksum. Rebuilding one Kubernetes version from the same
# pins takes a new name. The workflow's object key derives the same marker.
REVISION_MARKER=""
for entry in ${ISO_REVISIONS:-}; do
  if [[ ! "${entry}" =~ ^([0-9]+\.[0-9]+\.[0-9]+)=([1-9][0-9]*)$ ]]; then
    echo "!! ISO_REVISIONS must hold <version>=<revision> entries, got ${entry}" >&2
    exit 1
  fi
  if [[ "${BASH_REMATCH[1]}" == "${K8S_VERSION}" ]]; then
    REVISION_MARKER="-r${BASH_REMATCH[2]}"
  fi
done
BUILD_NAME="setup-v${K8S_VERSION}-calico${CALICO_VERSION}${REVISION_MARKER}-cs${CS_FORMAT}${CCM_MARKER}-${ARCH}"

mkdir -p "$OUTPUT_DIR"
workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

echo ">> Fetching upstream build script at ${UPSTREAM_REF}"
curl -fsSL "$UPSTREAM_URL" -o "$workdir/create-kubernetes-binaries-iso.sh"
echo "${UPSTREAM_SHA256}  $workdir/create-kubernetes-binaries-iso.sh" | sha256sum -c -
chmod +x "$workdir/create-kubernetes-binaries-iso.sh"

# Interface assertion: the released script takes a dashboard manifest URL as
# its sixth argument and bundles it as dashboard.yaml, which the release's
# node bootstrap applies. Upstream main has already replaced this with a
# Headlamp version argument, so a wrong ref would silently build an ISO the
# deployed release cannot finish provisioning. Refuse anything that does not
# present the classic contract; a CloudStack upgrade that changes the
# contract must update this script and manifests/dashboard.yaml deliberately.
if ! grep -q 'DASHBOARD_YAML_CONFIG' "$workdir/create-kubernetes-binaries-iso.sh"; then
  echo "!! Upstream script at ${UPSTREAM_REF} does not take DASHBOARD_YAML_CONFIG;" >&2
  echo "!! its ISO layout does not match the CloudStack ${CLOUDSTACK_VERSION} contract." >&2
  exit 1
fi

# The upstream script downloads the provider manifest from the
# cloudstack-kubernetes-provider main branch and bundles whatever image it
# names. With CCM_IMAGE set, the manifest comes from CCM_SOURCE_COMMIT with its
# single image line replaced, and the script reads that local file instead.
if [[ -n "${CCM_MARKER}" ]]; then
  upstream_provider_url='PROVIDER_URL="https://raw.githubusercontent.com/apache/cloudstack-kubernetes-provider/main/deployment.yaml"'
  if [[ "$(grep -cxF "$upstream_provider_url" "$workdir/create-kubernetes-binaries-iso.sh")" != 1 ]]; then
    echo "!! Upstream script at ${UPSTREAM_REF} no longer sets PROVIDER_URL as expected;" >&2
    echo "!! the CCM_IMAGE override cannot be applied." >&2
    exit 1
  fi
  provider_manifest="$workdir/provider.yaml"
  curl -fsSL "https://raw.githubusercontent.com/apache/cloudstack-kubernetes-provider/${CCM_SOURCE_COMMIT}/deployment.yaml" \
    -o "$provider_manifest"
  if [[ "$(grep -c 'image:' "$provider_manifest")" != 1 ]]; then
    echo "!! Provider manifest at ${CCM_SOURCE_COMMIT} does not carry exactly one image line" >&2
    exit 1
  fi
  sed -i -E "s#^([[:space:]]*image:).*#\1 ${CCM_IMAGE}#" "$provider_manifest"
  grep -qxE "[[:space:]]*image: ${CCM_IMAGE}" "$provider_manifest"
  sed -i "s#^PROVIDER_URL=.*#PROVIDER_URL=\"file://${provider_manifest}\"#" \
    "$workdir/create-kubernetes-binaries-iso.sh"
  echo ">> Cloud controller manager: ${CCM_IMAGE} (manifest from ${CCM_SOURCE_COMMIT})"
fi

# `ctr image export` hands the archive over through containerd's transfer
# service and can exit before it has written the last bytes. --local writes the
# archive in the ctr process itself, which ends when the file is complete.
export_call='sudo ctr image export "'
if [[ "$(grep -cF "$export_call" "$workdir/create-kubernetes-binaries-iso.sh")" != 1 ]]; then
  echo "!! Upstream script at ${UPSTREAM_REF} no longer exports images as expected" >&2
  exit 1
fi
sed -i 's/sudo ctr image export "/sudo ctr image export --local "/' \
  "$workdir/create-kubernetes-binaries-iso.sh"

# The ISO carries manifests/dashboard.yaml, a stand-in that satisfies the
# release's dashboard wait without running the Kubernetes Dashboard.
dashboard_manifest="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/manifests/dashboard.yaml"
if [[ ! -s "$dashboard_manifest" ]]; then
  echo "!! Missing $dashboard_manifest" >&2
  exit 1
fi

echo ">> Building ISO for k8s=$K8S_VERSION arch=$ARCH cloudstack=$CLOUDSTACK_VERSION"
"$workdir/create-kubernetes-binaries-iso.sh" \
  "$OUTPUT_DIR" \
  "$K8S_VERSION" \
  "$CNI_VERSION" \
  "$CRICTL_VERSION" \
  "$CNI_YAML_URL" \
  "file://${dashboard_manifest}" \
  "$BUILD_NAME" \
  "$ARCH" \
  ${ETCD_VERSION:+"$ETCD_VERSION"}

# Upstream may append a machine-arch suffix to the filename (e.g. -x86_64 for amd64).
# Discover the produced ISO rather than assuming the exact name.
iso_path=$(find "$OUTPUT_DIR" -maxdepth 1 -name "${BUILD_NAME}*.iso" -print -quit)
if [[ -z "$iso_path" || ! -f "$iso_path" ]]; then
  echo "!! No ISO matching ${BUILD_NAME}*.iso produced in $OUTPUT_DIR" >&2
  ls -la "$OUTPUT_DIR" >&2 || true
  exit 1
fi
iso_name="$(basename "$iso_path")"

# Content gate: assert the ISO carries every file the deploying CloudStack
# release consumes before anything is signed or published. A missing entry
# here is exactly the failure mode that otherwise only surfaces as a tenant
# cluster stuck in Alert.
echo ">> Validating ISO contents"
listing="$(isoinfo -f -i "$iso_path")"
for required in dashboard.yaml network.yaml kubeadm kubectl kubelet; do
  if ! grep -qiE "(^|/)${required}" <<<"$listing"; then
    echo "!! ${iso_name} is missing ${required}; refusing to publish" >&2
    exit 1
  fi
done
if [[ -n "${CCM_MARKER}" ]]; then
  if ! isoinfo -R -i "$iso_path" -x /provider.yaml | grep -qxE "[[:space:]]*image: ${CCM_IMAGE}"; then
    echo "!! ${iso_name} provider.yaml does not deploy ${CCM_IMAGE}; refusing to publish" >&2
    exit 1
  fi
  # The upstream script names each image archive after the last path element
  # of the image reference; ISO9660 names mangle '@' and ':', so read the Rock
  # Ridge names the node bootstrap sees.
  if ! isoinfo -R -f -i "$iso_path" | grep -qxF "/docker/${CCM_IMAGE##*/}.tar"; then
    echo "!! ${iso_name} does not carry the ${CCM_IMAGE} image archive; refusing to publish" >&2
    exit 1
  fi
fi

# Archive gate: read every image archive back out of the finished ISO and check
# it whole against its registry.
echo ">> Checking the image archives"
mkdir "$workdir/archives"
while IFS= read -r archive; do
  isoinfo -R -i "$iso_path" -x "$archive" > "$workdir/archives/${archive##*/}"
done < <(isoinfo -R -f -i "$iso_path" | grep -E '^/docker/[^/]+\.tar$')
"$(dirname "${BASH_SOURCE[0]}")/check-image-archives.sh" "$workdir/archives" "$ARCH"

echo ">> Built $iso_path ($(du -h "$iso_path" | cut -f1))"
sha256sum "$iso_path" > "${iso_path}.sha256"

# GPG-sign the ISO if a signing keyring is available. Requires either a
# pre-imported key in GNUPGHOME or the default gnupg directory.
if [[ -n "${SIGNING_KEY:-}" ]] && gpg --batch --list-secret-keys "$SIGNING_KEY" >/dev/null 2>&1; then
  gpg_args=(--batch --yes --local-user "$SIGNING_KEY")
  if [[ -n "${GPG_PASSPHRASE:-}" ]]; then
    # Feed the passphrase on fd 0 so it never appears in the process listing.
    gpg "${gpg_args[@]}" --pinentry-mode loopback --passphrase-fd 0 \
      --armor --detach-sign \
      --output "${iso_path}.asc" \
      "$iso_path" <<<"$GPG_PASSPHRASE"
  else
    gpg "${gpg_args[@]}" \
      --armor --detach-sign \
      --output "${iso_path}.asc" \
      "$iso_path"
  fi
  echo ">> Signed $iso_path -> ${iso_path}.asc"
fi

if [[ -n "${S3_BUCKET:-}" ]]; then
  echo ">> Uploading to s3://${S3_BUCKET}/${S3_PREFIX}"
  aws_opts=()
  [[ -n "${S3_ENDPOINT_URL:-}" ]] && aws_opts+=(--endpoint-url "$S3_ENDPOINT_URL")
  aws "${aws_opts[@]}" s3 cp "$iso_path"         "s3://${S3_BUCKET}/${S3_PREFIX}${iso_name}"
  aws "${aws_opts[@]}" s3 cp "${iso_path}.sha256" "s3://${S3_BUCKET}/${S3_PREFIX}${iso_name}.sha256"
  if [[ -f "${iso_path}.asc" ]]; then
    aws "${aws_opts[@]}" s3 cp "${iso_path}.asc" "s3://${S3_BUCKET}/${S3_PREFIX}${iso_name}.asc" \
      --content-type "application/pgp-signature"
  fi
  echo ">> Uploaded"
else
  echo ">> S3_BUCKET unset; skipping upload"
fi
