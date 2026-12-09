#!/usr/bin/env bash
# Build an offline installation bundle for Junction (and optionally Junction Enterprise).
#
# Run on a machine WITH internet access and the images already built or pullable.  The result is one tarball
# holding the container images (docker save), the packaged Helm chart, the install script, sha256 checksums of
# every file and a detached signature over the checksum list, which install.sh verifies before touching anything.
#
# Usage:
#   deploy/airgap/build-bundle.sh \
#     --version 2.2.0 \
#     --core-image registry.example.com/junction/junction-server:2.2.0 \
#     [--enterprise-image registry.example.com/junction/junction-enterprise:0.1.0] \
#     [--postgres-image docker.io/library/postgres:16.6-bookworm | --no-postgres] \
#     --signing-key /secure/junction-bundle-signing.pem \
#     [--helm-binary /usr/local/bin/helm] [--out ./dist] [--no-pull]
#
# Signing key: an RSA (3072+) or EC P-256/P-384 private key in PEM, e.g.
#   openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out junction-bundle-signing.pem
#   openssl pkey -in junction-bundle-signing.pem -pubout -out junction-bundle-signing.pub.pem
# The public half is given to customers out of band (support portal, contract annex), never inside the bundle.
#
# Environment: DOCKER (default "docker"; "podman" works), HELM (default "helm").
set -euo pipefail

DOCKER=${DOCKER:-docker}
HELM=${HELM:-helm}
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CHART_DIR=$(cd "$SCRIPT_DIR/../helm/junction" && pwd)

version=""
core_image=""
enterprise_image=""
pg_image="docker.io/library/postgres:16.6-bookworm"
signing_key=""
helm_binary=""
out_dir="./dist"
pull=1

die() { echo "build-bundle: $*" >&2; exit 1; }
log() { echo "==> $*" >&2; }

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version=${2:?}; shift 2 ;;
    --core-image) core_image=${2:?}; shift 2 ;;
    --enterprise-image) enterprise_image=${2:?}; shift 2 ;;
    --postgres-image) pg_image=${2:?}; shift 2 ;;
    --no-postgres) pg_image=""; shift ;;
    --signing-key) signing_key=${2:?}; shift 2 ;;
    --helm-binary) helm_binary=${2:?}; shift 2 ;;
    --out) out_dir=${2:?}; shift 2 ;;
    --no-pull) pull=0; shift ;;
    -h|--help) usage 0 ;;
    *) echo "unknown argument: $1" >&2; usage 2 ;;
  esac
done

[ -n "$version" ] || die "--version is required"
[ -n "$core_image" ] || die "--core-image is required"
[ -n "$signing_key" ] || die "--signing-key is required (the bundle is always signed)"
[ -r "$signing_key" ] || die "cannot read signing key $signing_key"
case "$version" in *[!A-Za-z0-9._+-]*) die "--version may only hold letters, digits and . _ + -" ;; esac
for tool in "$DOCKER" "$HELM" openssl sha256sum tar gzip; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed"
done
if [ -n "$helm_binary" ]; then
  [ -x "$helm_binary" ] || die "--helm-binary $helm_binary is not an executable"
fi

# "registry.example.com:5000/junction/junction-server:2.2.0" -> repository "junction/junction-server", tag "2.2.0".
# The repository kept is the path without the source registry, so install.sh can put it under the customer's.
split_ref() {
  local ref=$1 name tag first rest
  if [[ "$ref" == *@* ]]; then die "pass images by tag, not digest ($ref): the bundle records each image's digest itself"; fi
  name=${ref%:*}
  tag=${ref##*:}
  if [ "$name" = "$ref" ] || [[ "$tag" == */* ]]; then name=$ref; tag=latest; fi
  first=${name%%/*}
  rest=${name#*/}
  if [ "$first" != "$name" ] && { [[ "$first" == *.* ]] || [[ "$first" == *:* ]] || [ "$first" = localhost ]; }; then
    name=$rest
  fi
  if [[ "$name" != */* ]]; then name="library/$name"; fi
  printf '%s\t%s\n' "$name" "$tag"
}

bundle_name="junction-airgap-$version"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
stage="$work/$bundle_name"
mkdir -p "$stage/images" "$stage/charts" "$stage/bin"

: > "$stage/images.tsv"
save_image() {
  local role=$1 ref=$2 repo tag file id
  IFS=$'\t' read -r repo tag < <(split_ref "$ref")
  if [ "$pull" = 1 ]; then
    log "pulling $ref"
    "$DOCKER" pull "$ref" >/dev/null || die "could not pull $ref (use --no-pull for images built locally)"
  fi
  id=$("$DOCKER" image inspect --format '{{.Id}}' "$ref") || die "image $ref is not present locally"
  file="images/$role.tar.gz"
  log "saving $ref -> $file"
  "$DOCKER" save "$ref" | gzip -n -6 > "$stage/$file"
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$role" "$file" "$ref" "$repo" "$tag" "$id" >> "$stage/images.tsv"
}

save_image core "$core_image"
[ -n "$enterprise_image" ] && save_image enterprise "$enterprise_image"
[ -n "$pg_image" ] && save_image postgres "$pg_image"

log "packaging the Helm chart (version $version)"
"$HELM" lint "$CHART_DIR" >/dev/null
"$HELM" package "$CHART_DIR" --version "$version" --app-version "$version" --destination "$stage/charts" >/dev/null
chart_file=$(cd "$stage" && ls charts/junction-*.tgz)

cp "$SCRIPT_DIR/install.sh" "$stage/install.sh"
cp "$SCRIPT_DIR/README.md" "$stage/README.md"
chmod 0755 "$stage/install.sh"
if [ -n "$helm_binary" ]; then
  cp "$helm_binary" "$stage/bin/helm"
  chmod 0755 "$stage/bin/helm"
fi

# manifest.json: what the bundle is; written with printf so the build host needs no jq or python
created=$(date -u +%Y-%m-%dT%H:%M:%SZ)
{
  printf '{\n  "bundle": "%s",\n  "version": "%s",\n  "created": "%s",\n' "$bundle_name" "$version" "$created"
  printf '  "chart": "%s",\n  "images": [\n' "$chart_file"
  first=1
  while IFS=$'\t' read -r role file ref repo tag id; do
    [ "$first" = 1 ] || printf ',\n'
    first=0
    printf '    {"role": "%s", "file": "%s", "source": "%s", "repository": "%s", "tag": "%s", "id": "%s"}' \
      "$role" "$file" "$ref" "$repo" "$tag" "$id"
  done < "$stage/images.tsv"
  printf '\n  ]\n}\n'
} > "$stage/manifest.json"

log "checksumming"
(cd "$stage" && find . -type f -printf '%P\n' | LC_ALL=C sort | xargs -d '\n' sha256sum) > "$work/SHA256SUMS"
mv "$work/SHA256SUMS" "$stage/SHA256SUMS"

log "signing SHA256SUMS"
openssl dgst -sha256 -sign "$signing_key" -out "$stage/SHA256SUMS.sig" "$stage/SHA256SUMS"
# check the signature with the public half before shipping
openssl pkey -in "$signing_key" -pubout -out "$work/signing.pub.pem" 2>/dev/null
openssl dgst -sha256 -verify "$work/signing.pub.pem" -signature "$stage/SHA256SUMS.sig" "$stage/SHA256SUMS" >/dev/null \
  || die "the signature does not verify with the key's own public half"
fingerprint=$(openssl pkey -pubin -in "$work/signing.pub.pem" -outform DER | sha256sum | cut -d' ' -f1)

mkdir -p "$out_dir"
log "writing $out_dir/$bundle_name.tar"
tar -C "$work" -cf "$out_dir/$bundle_name.tar" "$bundle_name"
(cd "$out_dir" && sha256sum "$bundle_name.tar" > "$bundle_name.tar.sha256")

cat >&2 <<EOF

Bundle:      $out_dir/$bundle_name.tar
Checksum:    $(cut -d' ' -f1 "$out_dir/$bundle_name.tar.sha256")
Signing key: SHA-256 fingerprint of the public key $fingerprint
             (the customer compares this with the fingerprint published to them out of band)
EOF
