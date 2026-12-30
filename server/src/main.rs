mod access;
mod admin;
mod ai;
mod datasheet;
mod demo;
mod doc_refs;
mod doc_trash;
mod docs_assets;
mod downloads;
mod engine_bundle;
mod kicadlib;
mod modelgen;
mod models3d;
mod auth;
mod billing;
mod teams;
mod teamhooks;
mod tokens;
mod oidc;
mod onshape;
mod onshape_step;
mod jira;
mod ext;
mod blobs;
mod chat;
mod compact;
mod doc_actor;
mod dockind;
mod nonkicad_import;
mod kicad_check;
mod kicad_jobs;
mod native3d;
mod em_sim;
mod error;
mod fab_quote;
mod fonts;
mod git_remote;
mod local_folder;
mod ideas;
mod crash_reports;
mod email_routing;
mod github;
mod github_app;
mod http;
mod itemdoc;
mod itemmerge;
mod lenient_json;
mod merge;
mod libs;
mod mcp;
mod mcp_folders;
mod mcp_host;
mod oauth;
mod pages;
mod pcm;
mod parts;
mod persist;
mod prettify;
mod presence_lane;
mod project_peers;
mod projectlibs;
mod plugins;
mod registry;
mod shell;
mod sheets;
mod relay;
mod templates;
mod timetrack;
mod exports;
mod ipc_bridge;
mod mcad_addins;
mod fab_share;
mod lifecycle;
mod plm;
mod secrets;
mod dblib;
mod proposals;
mod versions;
mod ws;
mod wrl_convert;
mod gerber_import;
mod public_blocks;
mod library;
mod layout_reuse;
mod cad_presets;
mod traffic;
mod transfer;

use std::sync::atomic::AtomicUsize;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, patch, post, put};
use axum::Router;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

pub struct Config {
    pub public_url: String,
    /// Public-facing base URL for human links (share/invite).  Defaults to
    /// public_url.  Kept separate because public_url must stay on the host the
    /// GitHub OAuth callback is registered for, while share links should show
    /// the branded domain.
    pub site_url: String,
    pub jwt_secret: String,
    pub github_client_id: Option<String>,
    pub github_client_secret: Option<String>,
    /// GitHub's REST API and web (OAuth) hosts.  Overridable so the repo-sync tests can
    /// run against a local stand-in, and for GitHub Enterprise.
    pub github_api_url: String,
    pub github_web_url: String,
    /// Path to kicad-cli for SVG previews; previews are disabled when unset.
    pub kicad_cli: Option<String>,
    pub render_cache_dir: String,
    /// Extra hostnames (besides public_url) the browser may sign in from; the
    /// OAuth dance is brokered on public_url and the session handed back here.
    pub allowed_origins: Vec<String>,
    /// `KC_DEV_LOGIN=1`: enable `/auth/dev` (session cookie from a JWT minted with the
    /// server's own secret) so a local browser test rig can sign in without GitHub.
    pub dev_login: bool,
}

#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
    pub cfg: Arc<Config>,
    pub registry: Arc<registry::Registry>,
    pub color_counter: Arc<AtomicUsize>,
    /// Bumped whenever anybody's access to any project changes (role, removal,
    /// transfer, visibility, trash).  Live sockets cache their role per joined
    /// document; a changed epoch makes them look it up again (ws.rs).
    pub access_epoch: Arc<std::sync::atomic::AtomicU64>,
    /// The link to the other server replicas, if there are any (relay.rs).
    pub relay: Arc<relay::Relay>,
}

impl AppState {
    pub fn access_changed(&self) {
        self.access_epoch.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.relay.publish(serde_json::json!({ "t": "access" }));
    }

    /// Deliver a server-initiated event (a comment, a history restore, a snapshot
    /// request) to everyone who has the document open, on whichever replica.  Returns
    /// whether anybody could have received it.
    pub async fn doc_event(&self, doc_id: uuid::Uuid, msg: doc_actor::DocMsg) -> bool {
        use doc_actor::DocMsg;
        let relayed = match &msg {
            DocMsg::Comment { payload } => Some(serde_json::json!({ "t": "comment", "d": doc_id, "comment": payload })),
            DocMsg::Reset { seq } => Some(serde_json::json!({ "t": "reset", "d": doc_id, "seq": seq })),
            DocMsg::SnapshotNow => Some(serde_json::json!({ "t": "snapshot_now", "d": doc_id })),
            DocMsg::Notice { payload } => Some(serde_json::json!({ "t": "notice", "d": doc_id, "payload": payload })),
            _ => None,
        };
        let mut delivered = false;
        if let Some(tx) = self.registry.existing(doc_id) {
            delivered = tx.send(msg).await.is_ok();
        }
        if let Some(relayed) = relayed {
            if self.relay.others_alive() {
                self.relay.publish(relayed);
                delivered = true;
            }
        }
        delivered
    }
}

/// The MCP endpoint and the OAuth endpoints its clients call themselves (mcp.rs, oauth.rs).
/// They authenticate with a bearer token, never a cookie, so any origin may call them: a
/// browser-based MCP client is as welcome as a native one.
fn mcp_routes() -> Router<AppState> {
    use axum::http::{header, Method};
    use tower_http::cors::{Any, CorsLayer};
    Router::new()
        .route("/mcp", post(mcp::post).layer(DefaultBodyLimit::max(mcp::MAX_BODY_BYTES)).get(mcp::get).delete(mcp::delete))
        .route("/.well-known/oauth-protected-resource", get(oauth::protected_resource))
        .route("/.well-known/oauth-protected-resource/mcp", get(oauth::protected_resource))
        .route("/.well-known/oauth-authorization-server", get(oauth::authorization_server))
        .route("/.well-known/oauth-authorization-server/mcp", get(oauth::authorization_server))
        .route("/.well-known/openid-configuration", get(oauth::authorization_server))
        .route("/oauth/register", post(oauth::register))
        .route("/oauth/token", post(oauth::token))
        .route("/oauth/revoke", post(oauth::revoke))
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods([Method::GET, Method::POST, Method::DELETE, Method::OPTIONS])
                .allow_headers(Any)
                .expose_headers([header::WWW_AUTHENTICATE, header::HeaderName::from_static("mcp-session-id")]),
        )
}

#[cfg(not(target_env = "msvc"))]
#[global_allocator]
static GLOBAL: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

/// jemalloc's settings: a background thread returns pages freed for a few seconds to the system, so the
/// memory a large board export or tool call used goes back after it instead of staying with the process.
#[cfg(not(target_env = "msvc"))]
#[allow(non_upper_case_globals)]
#[export_name = "_rjem_malloc_conf"]
pub static malloc_conf: &[u8] = b"background_thread:true,dirty_decay_ms:5000,muzzy_decay_ms:5000\0";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    traffic::started();
    mcp::hosts().start_reaper();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,sqlx=warn".into()),
        )
        .init();

    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8080);
    let cfg = Config {
        public_url: std::env::var("PUBLIC_URL")
            .unwrap_or_else(|_| format!("http://localhost:{port}"))
            .trim_end_matches('/')
            .to_string(),
        site_url: std::env::var("SITE_URL")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| std::env::var("PUBLIC_URL").ok())
            .unwrap_or_else(|| format!("http://localhost:{port}"))
            .trim_end_matches('/')
            .to_string(),
        jwt_secret: std::env::var("JWT_SECRET").unwrap_or_else(|_| {
            tracing::warn!("JWT_SECRET not set — using a random secret; tokens won't survive restarts");
            auth::random_token()
        }),
        github_client_id: std::env::var("GITHUB_CLIENT_ID").ok().filter(|s| !s.is_empty()),
        github_client_secret: std::env::var("GITHUB_CLIENT_SECRET").ok().filter(|s| !s.is_empty()),
        github_api_url: std::env::var("GITHUB_API_URL")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "https://api.github.com".into())
            .trim_end_matches('/')
            .to_string(),
        github_web_url: std::env::var("GITHUB_WEB_URL")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "https://github.com".into())
            .trim_end_matches('/')
            .to_string(),
        kicad_cli: std::env::var("KICAD_CLI").ok().filter(|s| !s.is_empty()),
        render_cache_dir: std::env::var("RENDER_CACHE_DIR")
            .unwrap_or_else(|_| "./render-cache".into()),
        allowed_origins: std::env::var("ALLOWED_ORIGINS")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        dev_login: std::env::var("KC_DEV_LOGIN").map(|v| v == "1").unwrap_or(false),
    };
    if cfg.dev_login {
        tracing::warn!("KC_DEV_LOGIN=1 — /auth/dev accepts any JWT signed with JWT_SECRET (development only)");
    }
    if cfg.github_client_id.is_none() {
        tracing::warn!("GITHUB_CLIENT_ID/SECRET not set — sign-in disabled until configured");
    }

    let db_url = std::env::var("DATABASE_URL")
        .map_err(|_| anyhow::anyhow!("DATABASE_URL must be set"))?;

    // Railway's Postgres can come up after us: retry for a while.
    let pool = {
        let mut attempt = 0u32;
        loop {
            match PgPoolOptions::new()
                .max_connections(10)
                .acquire_timeout(Duration::from_secs(5))
                .connect(&db_url)
                .await
            {
                Ok(pool) => break pool,
                Err(e) if attempt < 12 => {
                    attempt += 1;
                    tracing::warn!("db connect failed (attempt {attempt}): {e}; retrying");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                Err(e) => return Err(e.into()),
            }
        }
    };
    sqlx::migrate!("./migrations").run(&pool).await?;
    pcm::set_pool(pool.clone());

    let (relay, relay_outbox) = relay::Relay::new();
    let state = AppState {
        pool: pool.clone(),
        cfg: Arc::new(cfg),
        registry: Arc::new(registry::Registry::new()),
        color_counter: Arc::new(AtomicUsize::new(0)),
        access_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        relay: relay.clone(),
    };
    relay::start(relay, relay_outbox, pool.clone(), state.registry.clone(), state.access_epoch.clone());

    {
        let state = state.clone();
        tokio::spawn(async move {
            if let Err(error) = demo::repair_split_ground(&state).await {
                tracing::error!("Devboard Demo ground scan failed: {error}");
            }
        });
    }

    fonts::spawn_refresh();
    teamhooks::start(state.clone());
    onshape::start(state.clone());

    // Stored schematics written before 2026-11-15 can carry a quoted `private` keyword KiCad refuses.
    {
        let pool = pool.clone();
        tokio::spawn(async move {
            match persist::repair_stored_private_properties(&pool).await {
                Ok(0) => {}
                Ok(n) => tracing::info!("private property keyword repaired in {n} stored snapshots"),
                Err(e) => tracing::error!("private property repair failed: {e}"),
            }
        });
    }

    // Daily pruning of ops/snapshots behind snapshot coverage.
    {
        let pool = pool.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(24 * 3600));
            loop {
                tick.tick().await;
                if let Err(e) = persist::prune(&pool).await {
                    tracing::error!("prune failed: {e}");
                }
            }
        });
    }

    let app = Router::new()
        .route("/", get(pages::home))
        .route("/app", get(pages::app_page))
        .route("/p/{id}/edit", get(pages::app_page))
        .route("/static/dist/editor.js", get(pages::editor_js))
        .route("/static/dist/editor.js.map", get(pages::editor_js_map))
        .route("/static/dist/autoroute.js", get(pages::autoroute_js))
        .route("/static/dist/autoroute.js.map", get(pages::autoroute_js_map))
        .route("/static/dist/viewer3d.js", get(pages::viewer3d_js))
        .route("/static/dist/mechanical.js", get(pages::mechanical_js))
        .route("/static/dist/assembly.js", get(pages::assembly_js))
        .route("/static/dist/cad-worker.js", get(pages::cad_worker_js))
        .route("/static/dist/engine-worker.js", get(pages::engine_worker_js))
        .route("/static/dist/sch-engine-worker.js", get(pages::sch_engine_worker_js))
        .route("/static/dist/local-git.js", get(pages::local_git_js))
        .route("/static/dist/system.js", get(pages::system_js))
        .route("/static/dist/system.js.map", get(pages::system_js_map))
        .route("/static/dist/cad-render.js", get(pages::cad_render_js))
        .route("/static/dist/sim-ngspice.js", get(pages::sim_ngspice_js))
        .route("/static/dist/newstroke-ext.js", get(pages::newstroke_ext_js))
        .route("/static/dist/fab.js", get(pages::fab_js))
        .route("/static/dist/fab.js.map", get(pages::fab_js_map))
        .route("/static/dist/freetype.wasm", get(pages::freetype_wasm))
        .route("/static/dist/kicad-icons.json", get(pages::kicad_icons_json))
        .route("/static/kicad-canvas.js", get(pages::canvas_js))
        .route("/static/sch-tools.js", get(pages::sch_tools_js))
        .route("/static/pcb-tools.js", get(pages::pcb_tools_js))
        .route("/static/props.js", get(pages::props_js))
        .route("/static/kicad-dialogs.js", get(pages::kicad_dialogs_js))
        .route("/static/dist/ui.js", get(pages::ui_js))
        .route("/static/dist/ui.js.map", get(pages::ui_js_map))
        .route("/static/dist/ui.css", get(pages::ui_css))
        .route("/static/theme.css", get(pages::theme_css))
        .route("/styleguide", get(pages::styleguide_page))
        .route("/docs", get(pages::docs_page))
        .route("/docs/", get(pages::docs_page))
        .route("/docs/pages.json", get(pages::docs_pages_json))
        .route("/docs/img/{name}", get(pages::docs_image))
        .route("/docs/{*page}", get(pages::docs_page))
        .route("/static/dist/docs.js", get(pages::docs_js))
        .route("/static/dist/styleguide.js", get(pages::styleguide_js))
        .route("/welcome", get(pages::landing_page))
        .route("/pricing", get(pages::pricing_page))
        .route("/download", get(downloads::releases))
        .route("/download/{os}", get(downloads::download))
        .route("/download/mcad/{kind}", get(mcad_addins::download))
        .route("/download/kicad-plugin", get(ipc_bridge::download_plugin))
        .route("/api/ipc/convert", post(ipc_bridge::convert).layer(DefaultBodyLimit::max(ipc_bridge::MAX_BODY_BYTES)))
        .route("/api/desktop/latest", get(downloads::latest))
        .route("/api/desktop/update", get(downloads::update))
        .route("/api/desktop/engine", get(engine_bundle::manifest))
        .route("/api/desktop/engine/files/{name}", get(engine_bundle::file))
        .route("/favicon.svg", get(pages::favicon))
        .route("/brand/{v}/{name}", get(pages::brand_file))
        .route("/favicon.ico", get(pages::favicon_ico))
        .route("/favicon.png", get(pages::icon_file))
        .route("/icon-64.png", get(pages::icon_file))
        .route("/icon-192.png", get(pages::icon_file))
        .route("/icon-512.png", get(pages::icon_file))
        .route("/apple-touch-icon.png", get(pages::icon_file))
        .route("/apple-touch-icon-precomposed.png", get(pages::icon_file))
        .route("/static/dist/landing.js", get(pages::landing_js))
        .route("/static/dist/landing.js.map", get(pages::landing_js_map))
        .route("/static/landing/{name}", get(pages::landing_image))
        .route("/static/landing/model/{lib}/{name}", get(kicadlib::landing_model))
        .route("/api/projects/{id}/info", get(http::project_info))
        .route("/api/projects/{id}/first-doc", get(http::first_doc_content))
        .route("/api/projects/{id}/peers", get(project_peers::project_peers))
        .route("/healthz", get(http::healthz))
        .route("/j/{token}", get(pages::join_page))
        .route("/auth/github/login", get(auth::github_login))
        .route("/auth/github/callback", get(auth::github_callback))
        .route("/signin", get(oidc::signin))
        .route("/auth/{provider}/login", get(oidc::login))
        .route("/auth/{provider}/callback", get(oidc::callback))
        .route("/auth/desktop/authorize", get(auth::desktop_authorize))
        .route("/auth/desktop/token", post(auth::desktop_token))
        .route("/auth/desktop/confirm", post(auth::desktop_confirm))
        .route("/api/me", get(auth::me))
        .route("/api/me/cad", axum::routing::put(auth::put_cad))
        .route("/api/me/wakatime", get(timetrack::get_settings).put(timetrack::put_settings).delete(timetrack::delete_settings))
        .route("/api/me/wakatime/test", post(timetrack::test_settings))
        .route("/api/me/time", get(timetrack::my_time))
        .route("/api/projects/{id}/time", get(timetrack::project_time))
        .route("/time", get(pages::app_page))
        .route("/ideas", get(pages::app_page))
        .route("/library", get(pages::app_page))
        .route("/ideas/{id}", get(pages::app_page))
        .route("/teams", get(pages::app_page))
        .route("/teams/{id}", get(pages::app_page))
        .route("/teams/join/{token}", get(pages::app_page))
        .route("/api/teams", get(teams::list).post(teams::create))
        .route("/api/teams/join/{token}", post(teams::join))
        .route("/api/teams/{id}", get(teams::get_one).patch(teams::edit).delete(teams::remove))
        .route("/api/teams/{id}/invites", post(teams::invite))
        .route("/api/teams/{id}/invites/{token}", delete(teams::revoke_invite))
        .route("/api/teams/{id}/members/{user}", patch(teams::set_member).delete(teams::remove_member))
        .route("/api/teams/{id}/audit", get(teams::audit_log))
        .route("/api/teams/{id}/billing/checkout", post(billing::checkout))
        .route("/api/teams/{id}/billing/portal", post(billing::portal))
        .route("/api/teams/{id}/billing/credits", post(billing::buy_credits))
        .route("/api/projects/{id}/team", put(teams::move_project))
        .route("/api/billing/me", get(billing::me))
        .route("/api/billing/stripe/webhook", post(billing::webhook))
        .route("/api/ideas", get(ideas::list).post(ideas::create))
        .route("/api/ideas/{id}", get(ideas::get_one).patch(ideas::edit).delete(ideas::remove))
        .route("/api/ideas/{id}/vote", post(ideas::vote))
        .route("/api/ideas/{id}/comments", post(ideas::comment))
        .route("/api/ideas/{id}/comments/{comment}", delete(ideas::remove_comment))
        .route("/api/ws-ticket", get(auth::ws_ticket))
        .route("/auth/adopt", get(auth::adopt))
        .route("/auth/dev", get(auth::dev_login))
        .route("/auth/logout", post(auth::logout))
        .route("/api/limits", get(http::limits))
        .route("/api/projects", post(http::create_project).layer(DefaultBodyLimit::max(http::MAX_UPLOAD_BODY_BYTES)).get(http::list_projects))
        .route(
            "/api/projects/{id}",
            get(http::get_project).patch(http::update_project).delete(http::delete_project),
        )
        .route("/api/projects/blank", post(http::create_blank_project))
        .route("/api/projects/demo", post(demo::open))
        .route("/api/templates", get(templates::list))
        .route("/api/templates/{id}/{name}", get(templates::picture))
        .route("/api/projects/from-template", post(templates::create))
        .route("/api/trash", get(http::list_trash))
        .route("/api/projects/{id}/undelete", post(http::undelete_project))
        .route("/api/projects/{id}/star", axum::routing::put(http::star_project).delete(http::unstar_project))
        .route("/api/projects/{id}/transfer", post(http::transfer_project))
        .route("/api/gallery", get(http::gallery))
        .route("/api/fabrication/pcbway/quote", post(fab_quote::pcbway).layer(DefaultBodyLimit::max(fab_quote::MAX_ARCHIVE_BYTES)))
        .route("/api/projects/{id}/preview.svg", get(http::preview_svg))
        .route("/api/projects/{id}/board-items", get(http::board_items))
        .route("/api/docs/{id}/preview", post(http::upload_preview))
        .route("/api/docs/{id}/preview.svg", get(http::doc_preview_svg))
        .route("/api/docs/{id}/items", get(http::doc_items))
        .route("/api/projects/{id}/docs", post(http::create_doc))
        .route("/api/projects/{id}/models/wrl-to-step", post(wrl_convert::wrl_to_step))
        .route("/api/public/design-blocks", get(public_blocks::list).post(public_blocks::publish).layer(DefaultBodyLimit::max(public_blocks::MAX_BODY_BYTES)))
        .route("/api/public/design-blocks/{id}", get(public_blocks::get_one).delete(public_blocks::remove).patch(public_blocks::patch))
        .route("/api/public/design-blocks/{id}/copy", post(public_blocks::copy))
        .route("/api/library", get(library::search))
        .route("/api/cad/presets", get(cad_presets::list).post(cad_presets::create).layer(DefaultBodyLimit::max(cad_presets::MAX_BODY_BYTES)))
        .route("/api/cad/presets/{id}", get(cad_presets::get_one).delete(cad_presets::remove).patch(cad_presets::patch).layer(DefaultBodyLimit::max(cad_presets::MAX_BODY_BYTES)))
        .route("/api/layout-reuse/search", get(layout_reuse::search))
        .route("/api/public/design-blocks/{id}/use", post(public_blocks::used))
        .route("/api/projects/{id}/import/gerbers", post(gerber_import::import_gerbers).layer(DefaultBodyLimit::max(gerber_import::MAX_BODY_BYTES)))
        .route("/api/projects/{id}/shell", post(shell::ensure_shell))
        .route("/api/projects/{id}/pcbs", post(shell::create_pcb))
        .route("/api/projects/{id}/folders/move", post(shell::move_folder))
        .route("/api/projects/{id}/folders/delete", post(shell::delete_folder))
        .route("/api/projects/{id}/docs/remove", post(doc_trash::remove))
        .route("/api/projects/{id}/doc-trash", get(doc_trash::list))
        .route("/api/projects/{id}/doc-trash/restore", post(doc_trash::restore))
        .route("/api/projects/{id}/doc-trash/purge", post(doc_trash::purge))
        .route("/api/projects/{id}/duplicate", post(shell::duplicate))
        .route("/api/projects/{id}/docs/transfer", post(transfer::transfer))
        .route("/api/projects/{id}/files", get(shell::files))
        .route("/api/projects/{id}/renamed", post(http::renamed_files))
        .route("/api/docs/{id}/content", get(http::doc_content))
        .route("/api/docs/{id}", delete(http::delete_doc).patch(http::move_doc))
        .route("/api/docs/{id}/remove-unused-sheet", post(sheets::remove_unused_sheet))
        .route("/api/projects/{id}/clone", post(http::clone_project))
        .route(
            "/api/docs/{id}/comments",
            get(http::list_comments).post(http::create_comment),
        )
        .route("/api/projects/{id}/comments", get(http::list_project_comments).post(http::create_project_comment))
        .route("/api/projects/{id}/chat", get(chat::list_messages).post(chat::post_message))
        .route("/api/projects/{id}/chat/read", post(chat::mark_messages_read))
        .route("/api/chat/{id}", axum::routing::patch(chat::edit_message).delete(chat::delete_message))
        .route(
            "/api/comments/{id}",
            axum::routing::patch(http::update_comment).delete(http::delete_comment),
        )
        .route("/gallery", get(pages::app_page))
        .route("/trash", get(pages::app_page))
        .route("/gallery-legacy", get(pages::gallery_page))
        .route("/p/{id}", get(pages::app_page))
        .route("/p/{id}/about", get(pages::project_page))
        .route("/p/{id}/live", get(pages::app_page))
        .route("/p/{id}/live-legacy", get(pages::live_page))
        .route("/api/projects/{id}/archive", get(http::download_archive))
        .route("/api/projects/{id}/links", post(http::create_link).get(http::list_links))
        .route("/api/projects/{id}/invites", post(http::invite))
        .route(
            "/api/projects/{id}/invites/{invite_id}",
            delete(http::revoke_invite).patch(http::set_invite_role),
        )
        .route("/api/users/search", get(http::search_users))
        .route("/api/projects/{id}/members", get(http::list_members))
        .route(
            "/api/projects/{id}/members/{member_id}",
            delete(http::remove_member).patch(http::set_member_role),
        )
        .route("/api/projects/{id}/leave", post(http::leave_project))
        .route("/api/projects/{id}/join", post(http::join_opened))
        .route(
            "/api/projects/{id}/permissions",
            get(http::get_permissions).patch(http::set_permissions),
        )
        .route("/api/links/{token}", delete(http::revoke_link))
        .route("/api/join/{token}", post(http::claim_link))
        .route("/api/docs/{doc_id}/snapshots", post(http::upload_snapshot).layer(DefaultBodyLimit::max(http::MAX_FILE_BODY_BYTES)))
        .route("/api/docs/{doc_id}/snapshots/{seq}", get(http::get_snapshot))
        // Version history and branches (versions.rs); the checkpoint routes are the old names
        .merge(versions::routes())
        .merge(exports::routes())
        .merge(fab_share::routes())
        .merge(lifecycle::routes())
        .merge(secrets::routes())
        .merge(plm::routes())
        .merge(jira::routes())
        .merge(onshape::routes())
        .merge(onshape_step::routes())
        .merge(teamhooks::routes())
        .merge(tokens::routes())
        .merge(ext::routes())
        .merge(dblib::routes())
        .merge(kicad_check::routes())
        .merge(kicad_jobs::routes())
        .merge(em_sim::routes())
        .merge(proposals::routes())
        .merge(crash_reports::routes())
        .merge(email_routing::routes())
        // GitHub repository sync (github.rs)
        .route("/auth/github/connect", get(auth::github_connect))
        .route("/auth/github/install", get(github_app::install))
        .route("/auth/github/installed", get(github_app::installed))
        .route("/admin", get(admin::page))
        .route("/api/admin/stats", get(admin::stats))
        .route("/api/admin/storage", get(admin::storage_status))
        .route("/api/admin/storage/compact", post(admin::storage_compact))
        .route("/api/admin/storage/expand", post(admin::storage_expand))
        .route("/static/dist/admin.js", get(admin::js))
        .route("/admin/github-app", get(github_app::admin_page))
        .route("/admin/github-app/created", get(github_app::admin_created))
        .route("/github", get(github::page))
        .route("/p/{id}/github", get(github::page))
        .route("/static/github.js", get(github::page_js))
        .route("/api/github", get(github::connection).delete(github::disconnect))
        .route("/api/github/repos", get(github::list_repos))
        .route("/api/github/scan", get(github::scan_repo))
        .route("/api/github/design-files", get(github::design_files))
        .route("/api/github/import", post(github::import_project))
        .route(
            "/api/projects/{id}/github",
            get(github::project_status).put(github::link_project).delete(github::unlink_project),
        )
        .route("/api/projects/{id}/github/diff", get(github::file_diff))
        .route("/api/projects/{id}/github/commits", get(github::file_commits))
        .route("/api/projects/{id}/github/file", get(github::file_at_commit))
        .route("/api/projects/{id}/github/push", post(github::push))
        .route("/api/projects/{id}/github/settings", post(github::settings))
        .route("/api/projects/{id}/github/pull", post(github::pull))
        .route("/api/projects/{id}/git-remote", get(git_remote::get_link).put(git_remote::put_link).delete(git_remote::delete_link))
        .route("/api/projects/{id}/local-folder/files", get(local_folder::files))
        .route("/api/projects/{id}/local-folder/file", get(local_folder::file).put(local_folder::put_file).delete(local_folder::delete_file).layer(DefaultBodyLimit::max(http::MAX_FILE_BYTES as usize)))
        .route("/api/projects/{id}/git-remote/status", post(git_remote::status))
        .route("/api/projects/{id}/git-remote/push", post(git_remote::push))
        .route("/api/projects/{id}/git-remote/pull", post(git_remote::pull))
        .route("/api/projects/{id}/github/relocate", post(github::relocate))
        .route("/api/projects/{id}/github/restore-file", post(github::restore_file))
        // The design assistant (ai.rs)
        .route("/api/ai/datasheet", post(datasheet::read))
        .route("/api/datasheet/pdf", post(datasheet::pdf))
        .route("/api/fonts/catalog", get(fonts::catalog_json))
        .route("/api/fonts/preview", get(fonts::preview))
        .route("/api/projects/{id}/fonts", get(fonts::project_fonts))
        .route("/api/projects/{id}/fonts/file", get(fonts::project_font_file).put(fonts::upload_project_font))
        .route("/api/docs/{id}/ops", get(ai::doc_ops))
        .route("/api/kicad-lib/list", get(kicadlib::list))
        .route("/api/kicad-lib/item", get(kicadlib::item))
        .route("/api/kicad-lib/index", get(kicadlib::all_items))
        .route("/api/kicad-lib/search", get(kicadlib::search))
        .route("/api/kicad-lib/model", get(kicadlib::model))
        .route("/api/kicad-lib/model-match", get(kicadlib::model_match))
        // 3D models drawn from footprints when a part has none (src/modelgen)
        .route("/api/models/generate", post(modelgen::service::generate))
        .route("/api/footprints/generate", post(modelgen::service::generate_footprint))
        // vendor parts and saved part libraries (src/parts)
        .route("/static/dist/parts.js", get(pages::parts_js))
        .route("/static/dist/parts.js.map", get(pages::parts_js_map))
        .route("/api/parts/vendors", get(parts::list_vendors))
        .route("/api/parts/sources", get(parts::sources::get).put(parts::sources::put))
        .route("/api/parts/keys/{vendor}", axum::routing::put(parts::put_key).delete(parts::delete_key))
        .route("/api/parts/search", get(parts::search))
        .route("/api/parts/recent", get(parts::recent::list).post(parts::recent::add).delete(parts::recent::forget))
        .route("/api/parts/part", get(parts::get_part))
        .route("/api/parts/status", post(parts::part_status))
        .route("/api/parts/quote", post(parts::quote))
        .route("/api/parts/cad", axum::routing::put(parts::link_cad))
        .route("/api/parts/model.step", get(parts::get_model))
        .route("/api/parts/image", get(parts::get_image))
        .route("/api/parts/model-file", get(parts::get_model_file))
        .route("/api/models3d/providers", get(models3d::list_providers))
        .route("/api/models3d/search", get(models3d::search))
        .route("/api/models3d/catalog", get(models3d::get_catalog))
        .route("/api/models3d/configure", get(models3d::configure))
        .route("/api/models3d/model", get(models3d::get_model))
        .route("/api/models3d/image", get(models3d::get_image))
        .route("/api/libraries", get(parts::list_libraries).post(parts::create_library))
        .route("/api/libraries/{id}", get(parts::get_library).patch(parts::update_library).delete(parts::delete_library))
        .route("/api/libraries/{id}/items", post(parts::add_item))
        .route("/api/libraries/{id}/items/{item}", axum::routing::patch(parts::update_item).delete(parts::remove_item))
        .route("/api/libraries/{id}/refresh", post(parts::refresh_library))
        .route("/api/libraries/{id}/copy", post(parts::copy_library))
        .route("/api/libraries/{id}/export.zip", get(parts::export_library))
        // web editor plugins (the per-account store, KiCad's repository and repositories a person added)
        .route("/api/plugins", get(plugins::list))
        .route("/api/plugins/action-order", get(plugins::action_order).put(plugins::save_action_order))
        .route("/api/plugins/pcm", get(pcm::list))
        .route("/api/plugins/repositories", get(pcm::repositories).post(pcm::add_repository))
        .route("/api/plugins/repositories/{id}", axum::routing::delete(pcm::remove_repository))
        .route("/api/plugins/repositories/{id}/plugins", get(pcm::repository_plugins))
        .route("/api/plugins/repositories/{id}/plugins/{identifier}", get(pcm::repository_plugin))
        .route("/api/plugins/repositories/{id}/plugins/{identifier}/icon", get(pcm::repository_icon))
        .route("/api/plugins/pcm/{identifier}", get(pcm::get))
        .route("/api/plugins/pcm/{identifier}/fetch", post(pcm::net_fetch))
        .route("/api/plugins/pcm/{identifier}/hosts", get(pcm::list_hosts).post(pcm::approve_host))
        .route("/api/plugins/pcm/{identifier}/hosts/{host}", axum::routing::delete(pcm::remove_host))
        .route("/api/plugins/pcm/{identifier}/icon", get(pcm::icon))
        .route("/api/plugins/{identifier}/files", get(plugins::plugin_files))
        .route("/static/pyodide/{file}", get(pcm::runtime))
        .route("/api/plugins/registry", get(plugins::registry_list))
        .route("/api/plugins/moderation", get(plugins::moderation_list))
        .route("/api/plugins/registry/{identifier}/report", post(plugins::registry_report))
        .route("/api/plugins/registry/{identifier}/moderate", post(plugins::registry_moderate))
        .route("/api/plugins/registry/{identifier}", get(plugins::registry_get).put(plugins::registry_publish).delete(plugins::registry_unpublish))
        .route("/api/projects/{id}/plugins", get(plugins::project_list))
        .route("/api/projects/{id}/plugins/{identifier}", axum::routing::put(plugins::project_recommend).delete(plugins::project_unrecommend))
        .route("/api/plugins/{identifier}", axum::routing::put(plugins::install).delete(plugins::uninstall))
        .route("/api/plugins/{identifier}/state", post(plugins::set_state))
        .route("/ws", get(ws::ws_handler))
        .merge(libs::routes())
        // AI assistants over MCP: the consent page, the Connected apps list and access keys (oauth.rs)
        .route("/oauth/authorize", get(oauth::authorize).post(oauth::decide))
        .route("/connect", get(oauth::connect_page))
        .route("/api/mcp/grants", get(oauth::list_grants))
        .route("/api/mcp/keys", post(oauth::create_key))
        .route("/api/mcp/grants/{id}", delete(oauth::delete_grant))
        .merge(mcp_routes())
        .layer(axum::middleware::from_fn(pages::cache_versioned_assets))
        .layer(axum::middleware::from_fn_with_state(state.clone(), pages::redirect_to_site))
        .layer(DefaultBodyLimit::max(50 * 1024 * 1024))
        .layer(tower_http::trace::TraceLayer::new_for_http())
        // SVG previews are ~10x smaller compressed; pages benefit too.
        .layer(tower_http::compression::CompressionLayer::new())
        // outside compression: counts the bytes that actually leave
        .layer(axum::middleware::from_fn(traffic::count))
        .with_state(state);

    // KC_BIND_ADDR narrows where the server listens (a test server on one machine uses 127.0.0.1).
    let bind_addr = std::env::var("KC_BIND_ADDR")
        .ok()
        .filter(|a| !a.trim().is_empty())
        .unwrap_or_else(|| "0.0.0.0".to_string());
    // TCP_NODELAY on every connection: a cursor update is one small frame, and Nagle would
    // hold it until the previous one is acknowledged (a round trip later).
    use axum::serve::ListenerExt;
    let listener = tokio::net::TcpListener::bind((bind_addr.trim(), port)).await?.tap_io(|tcp| {
        let _ = tcp.set_nodelay(true);
    });
    tracing::info!("kicad-collab-server listening on {}:{port}", bind_addr.trim());
    axum::serve(listener, app).await?;
    Ok(())
}
