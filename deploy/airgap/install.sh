#!/usr/bin/env bash
# Install or upgrade Junction from an offline bundle made by build-bundle.sh.  Needs no internet access.
#
# Run from inside the unpacked bundle (tar -xf junction-airgap-<version>.tar && cd junction-airgap-<version>):
#
#   ./install.sh --public-key /path/junction-bundle-signing.pub.pem \
#                --registry registry.corp.example:5000 \
#                [--namespace junction] [--release junction] [-f my-values.yaml ...] \
#                [--pull-secret regcred] [--skip-push] [--load-only] [--dry-run]
#
# Steps: verify the signature over SHA256SUMS with the public key you were given, verify every file's checksum,
# docker load each image, retag it under --registry and push it, then `helm upgrade --install` the bundled chart
# with every image pointed at --registry.  Re-running it with a newer bundle is the upgrade.
#
# Requires: docker (or DOCKER=podman), openssl, sha256sum, and helm (on the PATH or in the bundle's bin/), with
# kubectl access to the target cluster.  Log in to the private registry first (docker login).
set -euo pipefail

DOCKER=${DOCKER:-docker}
BUNDLE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

public_key=""
registry=""
namespace="junction"
release="junction"
pull_secret=""
push=1
load_only=0
dry_run=0
values_args=()

die() { echo "install: $*" >&2; exit 1; }
log() { echo "==> $*" >&2; }

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --public-key) public_key=${2:?}; shift 2 ;;
    --registry) registry=${2:?}; shift 2 ;;
    --namespace|-n) namespace=${2:?}; shift 2 ;;
    --release) release=${2:?}; shift 2 ;;
    -f|--values) [ -r "${2:?}" ] || die "cannot read values file $2"; values_args+=(-f "$2"); shift 2 ;;
    --pull-secret) pull_secret=${2:?}; shift 2 ;;
    --skip-push) push=0; shift ;;
    --load-only) load_only=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "unknown argument: $1" >&2; usage 2 ;;
  esac
done

[ -n "$public_key" ] || die "--public-key is required: the bundle is only installed once its signature checks out"
[ -r "$public_key" ] || die "cannot read $public_key"
[ -n "$registry" ] || die "--registry is required (host[:port][/path] of the private registry)"
registry=${registry%/}

if command -v helm >/dev/null 2>&1; then HELM=${HELM:-helm}
elif [ -x "$BUNDLE_DIR/bin/helm" ]; then HELM=${HELM:-$BUNDLE_DIR/bin/helm}
else HELM=${HELM:-}
fi
for tool in "$DOCKER" openssl sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed"
done
if [ "$load_only" = 0 ]; then
  [ -n "$HELM" ] || die "helm is not installed and the bundle has no bin/helm"
fi

cd "$BUNDLE_DIR"

log "verifying the signature over SHA256SUMS"
fingerprint=$(openssl pkey -pubin -in "$public_key" -outform DER | sha256sum | cut -d' ' -f1)
echo "    public key fingerprint: $fingerprint" >&2
openssl dgst -sha256 -verify "$public_key" -signature SHA256SUMS.sig SHA256SUMS >/dev/null \
  || die "SIGNATURE CHECK FAILED: this bundle was not signed with the key you were given, or was changed. Do not install it."

log "verifying checksums"
sha256sum --quiet -c SHA256SUMS || die "checksum mismatch: the bundle is damaged or was changed. Do not install it."

# every file present must be listed (nothing was slipped in beside the signed files)
unlisted=$(find . -type f ! -name SHA256SUMS ! -name SHA256SUMS.sig -printf '%P\n' | LC_ALL=C sort \
  | comm -23 - <(cut -d' ' -f3- SHA256SUMS | LC_ALL=C sort) || true)
[ -z "$unlisted" ] || die "files not covered by the signature: $unlisted"

version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' manifest.json)
chart=$(sed -n 's/^  "chart": "\(.*\)",$/\1/p' manifest.json)
if [ -z "$version" ] || [ ! -f "$chart" ]; then
  die "manifest.json does not name a version and a chart in the bundle"
fi
log "bundle version $version"

helm_set=(--set "global.imageRegistry=$registry")
while IFS=$'\t' read -r role file source repo tag id; do
  target="$registry/$repo:$tag"
  log "loading $role ($source)"
  "$DOCKER" load -i "$file" >/dev/null
  loaded=$("$DOCKER" image inspect --format '{{.Id}}' "$source") || die "$file did not contain $source"
  [ "$loaded" = "$id" ] || die "$source loaded as $loaded, but the manifest says $id"
  "$DOCKER" tag "$source" "$target"
  if [ "$push" = 1 ]; then
    log "pushing $target"
    "$DOCKER" push "$target" >/dev/null
  fi
  case "$role" in
    core) helm_set+=(--set "core.image.repository=$repo" --set "core.image.tag=$tag") ;;
    enterprise) helm_set+=(--set "enterprise.image.repository=$repo" --set "enterprise.image.tag=$tag") ;;
    postgres) helm_set+=(--set "postgresql.image.repository=$repo" --set "postgresql.image.tag=$tag") ;;
    *) die "unknown image role $role in images.tsv" ;;
  esac
done < images.tsv

if [ "$load_only" = 1 ]; then
  log "images are in $registry; skipping the chart (--load-only)"
  exit 0
fi
if [ -n "$pull_secret" ]; then
  helm_set+=(--set "global.imagePullSecrets[0].name=$pull_secret")
fi

helm_cmd=("$HELM" upgrade --install "$release" "$chart" --namespace "$namespace" --create-namespace
  "${values_args[@]}" "${helm_set[@]}" --wait --timeout 15m --atomic)
if [ "$dry_run" = 1 ]; then
  helm_cmd+=(--dry-run)
fi
log "installing chart $chart as release $release in namespace $namespace"
"${helm_cmd[@]}"

if [ "$dry_run" = 0 ]; then
  log "running the chart's health test"
  "$HELM" test "$release" --namespace "$namespace" --timeout 5m
fi
log "done: Junction $version"
