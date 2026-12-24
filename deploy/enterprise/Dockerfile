# syntax=docker/dockerfile:1
#
# junction-enterprise: the enterprise service beside a Junction server.
#
# Build from the root of the junction-enterprise repository (this file lives in the Junction repository's deploy/enterprise/):
#
#   docker build -f /path/to/junction/deploy/enterprise/Dockerfile -t registry.example.com/junction/junction-enterprise:0.1.0 /path/to/junction-enterprise
#
# The service is pure Rust with rustls (no OpenSSL) and embeds its SQL migrations at compile time
# (sqlx::migrate!("./migrations")), so the runtime image needs nothing but glibc, libgcc and CA certificates:
# gcr.io/distroless/cc-debian12 provides exactly that and runs as uid 65532 ("nonroot").

ARG RUST_VERSION=1.100
FROM rust:${RUST_VERSION}-slim-bookworm AS build
WORKDIR /app

# Dependencies first, against an empty main, so a source-only change reuses the cached dependency layer.
COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src/bin migrations \
    && echo 'fn main() {}' > src/main.rs \
    && echo 'fn main() {}' > src/bin/licgen.rs \
    && cargo build --release --locked --bin junction-enterprise \
    && rm -rf src

COPY src ./src
COPY migrations ./migrations
# cargo compares mtimes; touch so the real main.rs is rebuilt over the stub
RUN touch src/main.rs \
    && cargo build --release --locked --bin junction-enterprise \
    && cp target/release/junction-enterprise /junction-enterprise \
    && strip /junction-enterprise

FROM gcr.io/distroless/cc-debian12:nonroot
LABEL org.opencontainers.image.title="junction-enterprise" \
      org.opencontainers.image.description="Junction Enterprise service (SSO/SCIM, audit export, release approvals); talks to Junction over the extension API" \
      org.opencontainers.image.licenses="LicenseRef-Junction-Enterprise"
COPY --from=build /junction-enterprise /usr/local/bin/junction-enterprise
USER 65532:65532
ENV PORT=8200 \
    RUST_LOG=info
EXPOSE 8200
# Kubernetes probes GET /healthz over HTTP; distroless has no shell or curl, so no HEALTHCHECK here.
ENTRYPOINT ["/usr/local/bin/junction-enterprise"]
