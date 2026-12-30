# Deploying and operating Junction

Everything needed to run Junction and Junction Enterprise outside the hosted site: a Helm chart, the Enterprise
service's container image, an offline installer and a status page.

```
deploy/
  helm/junction/        Helm chart: core server, optional junction-enterprise, optional bundled PostgreSQL
  enterprise/Dockerfile         container image for junction-enterprise (built from the junction-enterprise repository)
  airgap/               signed offline bundle: build-bundle.sh, install.sh, README.md
  status/               status page (index.html), checker (check.py), targets.json, incidents.json, example data
```

## Architecture

```
            Ingress (TLS)
                 │  all traffic, including /enterprise/* and WebSockets
                 ▼
   ┌────────────────────────────┐   KC_ENTERPRISE_URL + KC_ENTERPRISE_SECRET    ┌──────────────────────┐
   │ core: kicad-collab-server  │ ────────────────────────────▶ │ junction-enterprise (:8200)  │
   │ :8080, N replicas (HPA)    │ ◀──────────────────────────── │ only the core may    │
   │ /healthz = SELECT 1        │   /api/ext/v1 (Bearer secret)  │ reach it (NetPol)    │
   └─────────────┬──────────────┘                                └──────────┬───────────┘
                 │ DATABASE_URL                                 ENTERPRISE_DATABASE_URL │
                 ▼                                                          ▼
          PostgreSQL: database "junction" (all designs, files, blobs)   database "junction_enterprise"
```

- The core keeps **all** durable data in PostgreSQL, including file contents (content-addressed, zstd-compressed
  blobs: `server/src/blobs.rs`).  Local disk holds only caches (rendered previews, KiCad libraries), so the chart
  mounts an `emptyDir` there by default and a PVC is optional.  There is no blob PVC because there is no local blob
  store.
- Replicas need nothing but the same `DATABASE_URL` and `JWT_SECRET`: no Redis, no sticky sessions
  (`server/README.md`, "Replicas").
- junction-enterprise has no ingress of its own: the browser reaches its pages at `/enterprise/*` through the core's proxy, which
  signs the user into an `X-Junction-User` header (`server/src/ext.rs`).

## Quick start (Helm)

```bash
helm upgrade --install junction deploy/helm/junction -n junction --create-namespace \
  --set publicUrl=https://junction.example.com \
  --set ingress.hosts[0].host=junction.example.com --set ingress.hosts[0].paths[0].path=/ \
  --set ingress.hosts[0].paths[0].pathType=Prefix \
  --set ingress.tls[0].secretName=junction-tls --set ingress.tls[0].hosts[0]=junction.example.com \
  --set core.config.githubClientId=Iv1.xxxx --set secrets.githubClientSecret=xxxx \
  --set core.config.admins=your-github-login
helm test junction -n junction
```

Enterprise: add `--set enterprise.enabled=true --set enterprise.licence=JENT1....` (better: `secrets.existingEeSecret`).
Managed database: `--set postgresql.enabled=false --set externalDatabase.url=postgres://...` (and
`externalDatabase.eeUrl` with Enterprise).  All options are documented in `helm/junction/values.yaml`.

What the chart creates: core Deployment + Service + Ingress (TLS) + HPA + PodDisruptionBudget; junction-enterprise
Deployment + ClusterIP Service + PDB when enabled; a PostgreSQL StatefulSet with a PVC and an init script that
creates the enterprise database when bundled (plus a
`pre-upgrade` hook Job that creates it when Enterprise is switched on for an existing release); Secrets (JWT secret, database URLs, the shared core/enterprise secret, licence),
generated once and kept across upgrades (`lookup`) unless you bring your own; NetworkPolicies (enterprise reachable only
from the core, PostgreSQL only from core and enterprise, enterprise egress limited to DNS, core and database); a ServiceAccount
without a token.  Every pod runs non-root with a read-only root filesystem, no capabilities and the
`RuntimeDefault` seccomp profile, so namespaces can enforce Pod Security `restricted`.

### Images

| Image | Built from | Notes |
|---|---|---|
| `junction/junction-server` | `server/Dockerfile` (context `server/`) | Ubuntu 24.04 base, includes node, openEMS, kicad-cli.  The image sets no `USER`; the chart runs it as uid 10001 |
| `junction/junction-enterprise` | `deploy/enterprise/Dockerfile` (context: the junction-enterprise repository root) | distroless `cc-debian12:nonroot`, uid 65532 |
| `library/postgres` | upstream `postgres:16.6-bookworm` | only with `postgresql.enabled` |

```bash
docker build -t registry.example.com/junction/junction-server:2.2.0 --build-arg JUNCTION_RELEASE=v2.2.0 server
docker build -f deploy/enterprise/Dockerfile -t registry.example.com/junction/junction-enterprise:0.1.0 /path/to/junction-enterprise
```

Set `global.imageRegistry` to pull every image from a mirror, and `*.image.digest` to pin by digest.

## Configuration reference

The chart sets these for you; anything else goes in `core.extraEnv` / `core.extraEnvFrom`.

**Core** (read in `server/src/main.rs` and the modules named):

| Variable | Chart value | Meaning |
|---|---|---|
| `DATABASE_URL` | Secret (`postgresql.*` / `externalDatabase.url`) | PostgreSQL URL; required |
| `JWT_SECRET` | Secret (`secrets.jwtSecret`, generated) | signs sessions, derives the key for stored GitHub tokens; without it a random one is used and sessions die on restart |
| `PUBLIC_URL` | `publicUrl` / first ingress host | public address (OAuth callbacks, links, MCP) |
| `SITE_URL` | `core.extraEnv` | marketing site address when different from `PUBLIC_URL` |
| `PORT`, `KC_BIND_ADDR` | fixed `8080`, all addresses | listen port and address |
| `KC_ENTERPRISE_URL`, `KC_ENTERPRISE_SECRET` | set when `enterprise.enabled` | the Enterprise service and the shared secret (32+ characters) (`ext.rs`) |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | `core.config.githubClientId`, `secrets.githubClientSecret` | GitHub OAuth sign-in; sign-in is off without them |
| `GITHUB_API_URL`, `GITHUB_WEB_URL` | `core.config.githubApiUrl`, `githubWebUrl` | GitHub Enterprise Server |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | `core.extraEnv` | a hand-made GitHub App (`github_app.rs`) |
| `KC_ADMINS` | `core.config.admins` | GitHub logins that administer the server |
| `ALLOWED_ORIGINS` | `core.config.allowedOrigins` | extra CORS origins |
| `RENDER_CACHE_DIR`, `KC_LIBS_CACHE_DIR` | fixed under `/var/cache/junction` | on-disk caches |
| `KICAD_LIBS_URL`, `KC_LIBS_SYMBOLS_URL`, `KC_LIBS_FOOTPRINTS_URL`, `KC_LIBS_REF`, `KC_LIBS_TEMPLATES_URL` | `core.config.kicadLibsUrl`, `libs*` | where KiCad libraries come from (mirrors for offline sites) |
| `KC_FREE_STORAGE_BYTES` | `core.config.freeStorageBytes` | per-account storage allowance (default 2 GiB) |
| `KC_EM_JOBS`, `KC_EM_THREADS`, `KC_EM_TIMEOUT_S`, `KC_EM_PYTHON` | `core.config.em*` | openEMS simulation limits |
| `KC_NODE`, `KC_PYODIDE_DIR`, `KICAD_CLI`, `KICAD_IMPORT_CLI`, `KC_PDFTOPPM` | image defaults | helper programs inside the image |
| `KC_EXTRA_CA_FILE`, `SSL_CERT_FILE` | `core.extraEnv` + `extraVolumes` | extra CA roots for outbound TLS (an inspecting proxy) |
| `ENGINE_SIGNING_KEY` | `core.extraEnv` (from a Secret) | signs the desktop engine bundle (`engine_bundle.rs`) and the desktop app's updates (`downloads.rs`) |
| `DESKTOP_UPDATES_PAUSED` | `core.extraEnv` | any value but empty or `0` pauses the desktop app's automatic updates (`downloads.rs`): a new version is still announced, with the download page, and copies that have it ready hold it back until this is removed |
| `KC_BILLING`, `KC_STRIPE_*` | not used for Enterprise | hosted-site billing |
| `KC_DEV_LOGIN` | never set in production | development-only login |
| Part vendors and 3D models: `MOUSER_API_KEY`, `DIGIKEY_*`, `FARNELL_API_KEY`, `MCMASTER_*`, `TRACEPARTS_*`, `MODELS3D_*`; AI: `GEMINI_API_KEY`, `MODELGEN_AI_*` | `core.extraEnvFrom` | optional integrations (`server/README.md`) |
| `RUST_LOG` | `core.config.logLevel` | log filter |

Cloudflare, or whatever else stands in front of the server, must never put a bot check in front of `/api/desktop/*`: the
desktop app asks there for updates, and no browser is there to answer the check.

**junction-enterprise** (`src/main.rs`, `src/licence.rs` in that repository):

| Variable | Chart value | Meaning |
|---|---|---|
| `ENTERPRISE_DATABASE_URL` | Secret (`postgresql.eeDatabase` / `externalDatabase.eeUrl`) | its own PostgreSQL database, never Junction's |
| `ENTERPRISE_CORE_URL` | `http://<release>:<core.service.port>` | the core, inside the cluster |
| `ENTERPRISE_SECRET` | Secret, same value as `KC_ENTERPRISE_SECRET` | shared secret, 32+ characters (startup fails otherwise) |
| `ENTERPRISE_PUBLIC_URL` | `publicUrl` | the site people use; enterprise pages live at `{it}/enterprise/` |
| `ENTERPRISE_LICENCE` | `enterprise.licence` / Secret | `JENT1.<terms>.<signature>`; without a valid one features answer 402 |
| `PORT` | `enterprise.port` (8200) | listen port |

## Offline installation

`airgap/build-bundle.sh` saves the images, packages the chart, writes sha256 checksums and signs them;
`airgap/install.sh` verifies the signature and checksums, loads the images into a private registry and installs
the chart with no internet access.  See [airgap/README.md](airgap/README.md), including upgrades.

## Status page

`status/index.html` is a single self-contained page that polls `status.json` every minute (or `?src=<url>`) and
shows the core, editor, enterprise and database components with 90-day uptime bars, active incidents and incident
history.  `status/check.py` (Python 3 standard library) probes a deployment and writes that file:

```bash
python3 deploy/status/check.py --config targets.json --out /srv/status/status.json --incidents incidents.json
```

Run it every minute from outside the cluster it watches, e.g. a systemd timer on the status host:

```ini
# /etc/systemd/system/junction-status.service
[Service]
Type=oneshot
User=status
ExecStart=/usr/bin/python3 /opt/junction-status/check.py --config /etc/junction-status/targets.json \
  --out /srv/status/status.json --incidents /etc/junction-status/incidents.json
# /etc/systemd/system/junction-status.timer
[Timer]
OnCalendar=*-*-* *:*:00
[Install]
WantedBy=timers.target
```

Serve `index.html` and `status.json` from any static host on a different provider from the one it monitors.
`status/status.example.json` is example data for previewing the page (copy it to `status.json`).  The checker opens
an incident automatically after two failed checks and resolves it when checks pass; write maintenance notices and
human updates in `incidents.json`.  It exits 1 on a major outage, so it can also drive alerting.

## Validating changes to this directory

```bash
helm lint deploy/helm/junction
helm lint deploy/helm/junction -f deploy/helm/junction/ci/enterprise-values.yaml
for v in "" "-f deploy/helm/junction/ci/enterprise-values.yaml" "-f deploy/helm/junction/ci/external-db-values.yaml"; do
  helm template t deploy/helm/junction $v | kubeconform -strict -summary -kubernetes-version 1.29.0 -
done
shellcheck deploy/airgap/*.sh
python3 -m py_compile deploy/status/check.py
```
