# Offline (air-gapped) installation

An air-gapped site gets Junction as one signed tarball: the container images, the Helm chart and the install
script.  Nothing in the install reaches the internet.

## What is in a bundle

```
junction-airgap-<version>/
  images/core.tar.gz        docker save of the Junction server image
  images/enterprise.tar.gz          docker save of junction-enterprise (Enterprise bundles only)
  images/postgres.tar.gz    docker save of PostgreSQL (unless built with --no-postgres)
  charts/junction-<version>.tgz
  images.tsv                role, file, source ref, repository, tag, image ID (read by install.sh)
  manifest.json             the same, for people and tooling
  install.sh, README.md
  bin/helm                  only when built with --helm-binary
  SHA256SUMS                sha256 of every file above
  SHA256SUMS.sig            signature over SHA256SUMS (vendor's bundle-signing key)
```

`install.sh` refuses to continue unless the signature verifies against the public key the customer holds, every
checksum matches, every file is listed, and every loaded image has the image ID recorded in the manifest.

## Building a bundle (vendor side, online)

```bash
# once: the bundle-signing key pair.  Keep the private key in the release vault / HSM.
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out junction-bundle-signing.pem
openssl pkey -in junction-bundle-signing.pem -pubout -out junction-bundle-signing.pub.pem

# images: the core from server/Dockerfile, enterprise from deploy/enterprise/Dockerfile (built from the junction-enterprise repo)
docker build -t registry.example.com/junction/junction-server:2.2.0 --build-arg JUNCTION_RELEASE=v2.2.0 server
docker build -f deploy/enterprise/Dockerfile -t registry.example.com/junction/junction-enterprise:0.1.0 ../junction-enterprise

deploy/airgap/build-bundle.sh --version 2.2.0 \
  --core-image registry.example.com/junction/junction-server:2.2.0 \
  --enterprise-image registry.example.com/junction/junction-enterprise:0.1.0 \
  --signing-key /vault/junction-bundle-signing.pem \
  --helm-binary "$(command -v helm)" --no-pull --out dist/
```

Pin `JUNCTION_RELEASE` when building the core image for a bundle: the default (`latest`) asks GitHub for the
newest desktop release at build time, which an air-gapped *install* never does but a reproducible *bundle* should
not depend on.

The script prints the bundle's sha256 and the public key fingerprint.  Send the customer the tarball through their
transfer channel (data diode, scanned media) and the fingerprint through a different one (support portal).

## Installing (customer side, offline)

Prerequisites on the install host: docker or podman, openssl, sha256sum, kubectl access to the cluster, a private
registry the cluster can pull from (Harbor, Artifactory, `registry:2`), and helm (or a bundle built with `bin/helm`).

```bash
sha256sum -c junction-airgap-2.2.0.tar.sha256       # the checksum sent with the tarball
tar -xf junction-airgap-2.2.0.tar && cd junction-airgap-2.2.0
openssl pkey -pubin -in junction-bundle-signing.pub.pem -outform DER | sha256sum   # compare with the fingerprint you were sent

docker login registry.corp.example:5000
./install.sh --public-key ../junction-bundle-signing.pub.pem \
  --registry registry.corp.example:5000 \
  --namespace junction --release junction \
  -f ../site-values.yaml
```

A minimal `site-values.yaml` for an offline site:

```yaml
publicUrl: https://junction.corp.example
ingress:
  hosts: [{host: junction.corp.example, paths: [{path: /, pathType: Prefix}]}]
  tls: [{secretName: junction-tls, hosts: [junction.corp.example]}]   # a certificate from your internal CA
core:
  config:
    admins: "alice,bob"
    githubClientId: "..."          # GitHub Enterprise Server OAuth app
    githubApiUrl: https://ghe.corp.example/api/v3
    githubWebUrl: https://ghe.corp.example
    # KiCad's libraries from an internal mirror (server/scripts/kicad-libs-mirror.mjs, or archives on any web server)
    kicadLibsUrl: https://kicad-mirror.corp.example
    libsSymbolsUrl: https://files.corp.example/kicad/kicad-symbols-{ref}.zip
    libsFootprintsUrl: https://files.corp.example/kicad/kicad-footprints-{ref}.zip
secrets:
  githubClientSecret: "..."
enterprise:
  enabled: true
  licence: "JENT1...."               # licences are checked offline against a key built into junction-enterprise
```

Flags: `--skip-push` when the cluster's nodes pull from the local Docker daemon (single-node k3s / kind);
`--load-only` to only fill the registry; `--dry-run` to render without applying; `--pull-secret regcred` when
the registry needs credentials (create the Secret in the namespace first).

What works offline and what does not: editing, collaboration, storage, MCP, exports, simulation (ngspice, openEMS)
and Enterprise features all run inside the cluster.  Features that call third parties (part vendors' APIs, GitHub.com,
AI providers, Google Fonts) stay off unless their endpoints are reachable or mirrored.  Junction Enterprise licences
are verified offline (an ed25519 signature checked against the key in the binary), with 14 days of grace after expiry.

## Upgrades

1. Get the new bundle and verify it exactly as above.
2. Back up the database (`pg_dump -Fc`, or a managed snapshot) — migrations run on start and only go forward.
3. Run `./install.sh` from the new bundle with the **same** `--release`, `--namespace` and values files.  It is a
   `helm upgrade --install --atomic --wait`: the core rolls one pod at a time (`maxUnavailable: 0`), and a failed
   rollout is rolled back automatically.  Generated secrets (JWT, database password, enterprise shared secret) are kept.
4. `helm test junction -n junction` runs again at the end; check `/healthz` and sign in.

Rolling back: `helm rollback junction <revision> -n junction` restores the previous images and settings, but not the
database schema; to go back across a migration restore the backup from step 2.

Skipping versions is supported: migrations are cumulative and run in order.
