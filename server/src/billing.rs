//! The hosted Team plan's billing (enterprise plan, phase 1): plans and what each allows,
//! editor seats, server compute credits, and Stripe Checkout, Customer Portal and webhooks.
//!
//! Billing is off unless `KC_BILLING=1`.  Off (every self-hosted server) means no limits
//! at all: every team and account gets the Team allowances, nothing is metered, and the
//! billing endpoints answer 404.  The hosted service turns it on with:
//!
//! - `KC_STRIPE_SECRET`          Stripe secret key (sk_live_… / sk_test_…)
//! - `KC_STRIPE_WEBHOOK_SECRET`  the webhook endpoint's signing secret (whsec_…)
//! - `KC_STRIPE_PRICE_MONTH`     price id of Team, per editor per month ($24)
//! - `KC_STRIPE_PRICE_YEAR`      price id of Team, per editor per year ($240)
//! - `KC_STRIPE_PRICE_CREDITS`   price id of a 1,000-credit pack ($10), optional
//! - `KC_STRIPE_API`             API base, for tests (default https://api.stripe.com)
//! - `KC_STRIPE_MANAGED`         `1` sells through Stripe Managed Payments (Stripe is the merchant of
//!                               record and files sales tax, VAT and GST).  Checkout then sends
//!                               `managed_payments[enabled]` and leaves out the tax and customer-update
//!                               fields Stripe controls itself.  Each product needs an eligible tax code.
//!
//! Endpoints:
//! - `GET  /api/billing/me` — my own plan, credits and limits
//! - `POST /api/teams/{id}/billing/checkout` — admins: `{interval: month|year}` → `{url}` (Stripe Checkout)
//! - `POST /api/teams/{id}/billing/portal` — admins → `{url}` (Stripe Customer Portal)
//! - `POST /api/teams/{id}/billing/credits` — admins: `{packs}` → `{url}` (one-off credit packs)
//! - `POST /api/billing/stripe/webhook` — Stripe's events, signature checked
//!
//! Stripe is the record of what was paid; the `subscriptions` row is the record of what is
//! allowed, updated only from signed webhook events, and read on every check.  A failed
//! payment keeps the plan for `DUNNING_DAYS`; after that the team falls back to Free
//! allowances (nothing is deleted).

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::teams::TeamRole;
use crate::AppState;

const GB: i64 = 1024 * 1024 * 1024;
/// Days a team keeps its plan after a payment fails.
pub const DUNNING_DAYS: i64 = 14;
pub const TRIAL_DAYS: i64 = 14;
/// Editors a team on the Free plan may have, so a small group can try a team before paying.
pub const FREE_TEAM_EDITORS: i64 = 3;
/// Webhook timestamps older than this are refused (replays).
const SIGNATURE_TOLERANCE_SECS: i64 = 300;
pub const CREDITS_PER_PACK: i64 = 1000;
/// The Stripe API version every request asks for.  Managed Payments needs 2025-03-31.basil or later;
/// from this version a subscription's period sits on its items, which `subscription_facts` reads.
/// The webhook endpoint should be created with the same version.
const STRIPE_VERSION: &str = "2025-03-31.basil";

/// Storage of the hosted Free plan: 2 GB, or KC_FREE_STORAGE_BYTES where the operator sets another.
fn free_storage() -> i64 {
    std::env::var("KC_FREE_STORAGE_BYTES").ok().and_then(|v| v.parse().ok()).filter(|&b: &i64| b > 0).unwrap_or(2 * GB)
}

pub fn enabled() -> bool {
    std::env::var("KC_BILLING").map(|v| v == "1").unwrap_or(false)
}

/// Stripe Managed Payments (KC_STRIPE_MANAGED=1): Stripe works out and files the tax, so Checkout
/// must not ask for automatic tax, tax IDs or customer updates.
fn managed() -> bool {
    std::env::var("KC_STRIPE_MANAGED").map(|v| v == "1").unwrap_or(false)
}

/// The tax fields of a Checkout Session: Stripe Tax on our own account, or Managed Payments.
fn tax_fields(form: &mut Vec<(String, String)>, subscription: bool) {
    if managed() {
        form.push(kv("managed_payments[enabled]", "true"));
    } else {
        form.push(kv("automatic_tax[enabled]", "true"));
        if subscription {
            form.push(kv("tax_id_collection[enabled]", "true"));
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plan {
    Free,
    Team,
    /// Team, plus team webhooks and org API tokens: a contract, granted by hand (`teams.plan = 'enterprise'`).
    Enterprise,
}

impl Plan {
    pub fn as_str(self) -> &'static str {
        match self {
            Plan::Free => "free",
            Plan::Team => "team",
            Plan::Enterprise => "enterprise",
        }
    }
}

/// What a plan allows.  `None` is no limit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entitlements {
    pub plan: Plan,
    pub storage_bytes: Option<i64>,
    pub history_days: Option<i64>,
    pub monthly_credits: Option<i64>,
    pub max_editors: Option<i64>,
    pub audit: bool,
    pub team_libraries: bool,
    pub jira: bool,
    /// Team webhooks (teamhooks.rs).
    pub webhooks: bool,
    /// Org API tokens (tokens.rs).
    pub api_tokens: bool,
}

/// The allowances of a plan for `editors` editor seats (billing on).
pub fn allowances(plan: Plan, editors: i64) -> Entitlements {
    match plan {
        Plan::Free => Entitlements {
            plan, storage_bytes: Some(free_storage()), history_days: Some(90), monthly_credits: Some(500),
            max_editors: Some(FREE_TEAM_EDITORS), audit: false, team_libraries: false, jira: false, webhooks: false, api_tokens: false,
        },
        Plan::Team | Plan::Enterprise => Entitlements {
            plan, storage_bytes: Some(50 * GB + 10 * GB * editors.max(1)), history_days: None,
            monthly_credits: Some(3000 * editors.max(1)), max_editors: None, audit: true, team_libraries: true, jira: true,
            webhooks: plan == Plan::Enterprise, api_tokens: plan == Plan::Enterprise,
        },
    }
}

/// No limits: what every account and team gets when billing is off (self-hosted).
pub fn unlimited() -> Entitlements {
    Entitlements {
        plan: Plan::Team, storage_bytes: None, history_days: None, monthly_credits: None, max_editors: None,
        audit: true, team_libraries: true, jira: true, webhooks: true, api_tokens: true,
    }
}

/// The plan a subscription in `status` gives now, before any hand-given grant.
pub fn plan_for_status(status: &str, past_due_since: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Plan {
    match status {
        "active" | "trialing" => Plan::Team,
        "past_due" => match past_due_since {
            Some(t) if now - t > chrono::Duration::days(DUNNING_DAYS) => Plan::Free,
            _ => Plan::Team,
        },
        _ => Plan::Free,
    }
}

/// The plan a team has now: a hand-given grant (`teams.plan = 'team'` or `'enterprise'` with a note, for
/// schools and open hardware), or what its subscription gives.
pub async fn team_plan(pool: &PgPool, team_id: Uuid) -> Result<Plan, sqlx::Error> {
    let row = sqlx::query(
        "SELECT t.plan, t.plan_note, s.status, s.past_due_since FROM teams t LEFT JOIN subscriptions s ON s.team_id = t.id WHERE t.id = $1",
    )
    .bind(team_id)
    .fetch_optional(pool)
    .await?;
    let Some(r) = row else { return Ok(Plan::Free) };
    let granted = !r.get::<String, _>("plan_note").is_empty();
    match r.get::<String, _>("plan").as_str() {
        "enterprise" if granted => return Ok(Plan::Enterprise),
        "team" if granted => return Ok(Plan::Team),
        _ => {}
    }
    Ok(match r.get::<Option<String>, _>("status") {
        Some(s) => plan_for_status(&s, r.get("past_due_since"), Utc::now()),
        None => Plan::Free,
    })
}

/// Editor seats a team uses: owners, admins and members (members are editors unless the team
/// makes them viewers or commenters), plus anyone else holding editor on a team project.
/// Viewers and commenters never take a seat.
pub async fn editor_seats(pool: &PgPool, team_id: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COUNT(DISTINCT uid) FROM (
             SELECT m.user_id AS uid FROM team_members m JOIN teams t ON t.id = m.team_id JOIN users bu ON bu.id = m.user_id
              WHERE m.team_id = $1 AND bu.bot_team_id IS NULL AND (m.role IN ('owner', 'admin') OR (m.role = 'member' AND t.member_role = 'editor'))
             UNION
             SELECT perm.user_id FROM permissions perm JOIN projects p ON p.id = perm.project_id
              WHERE p.team_id = $1 AND p.deleted_at IS NULL AND perm.role = 'editor' AND perm.user_id IS NOT NULL
             UNION
             SELECT p.owner_id FROM projects p WHERE p.team_id = $1 AND p.deleted_at IS NULL
         ) s",
    )
    .bind(team_id)
    .fetch_one(pool)
    .await
}

pub async fn entitlements(pool: &PgPool, team_id: Uuid) -> Result<Entitlements, sqlx::Error> {
    if !enabled() {
        return Ok(unlimited());
    }
    let plan = team_plan(pool, team_id).await?;
    Ok(allowances(plan, editor_seats(pool, team_id).await?))
}

pub async fn has_live_subscription(pool: &PgPool, team_id: Uuid) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM subscriptions WHERE team_id = $1 AND status IN ('active', 'trialing', 'past_due') AND NOT cancel_at_period_end)",
    )
    .bind(team_id)
    .fetch_one(pool)
    .await
}

/// Start of the current calendar month (UTC): credits reset then.
fn month_start(now: DateTime<Utc>) -> DateTime<Utc> {
    use chrono::{Datelike, TimeZone};
    Utc.with_ymd_and_hms(now.year(), now.month(), 1, 0, 0, 0).single().unwrap_or(now)
}

/// Credits used this month by a team, or by one person outside any team.
pub async fn credits_used(pool: &PgPool, team_id: Option<Uuid>, user_id: i64) -> Result<i64, sqlx::Error> {
    let since = month_start(Utc::now());
    let used: Option<i64> = match team_id {
        Some(t) => sqlx::query_scalar("SELECT SUM(credits)::bigint FROM compute_usage WHERE team_id = $1 AND created_at >= $2")
            .bind(t).bind(since).fetch_one(pool).await?,
        None => sqlx::query_scalar("SELECT SUM(credits)::bigint FROM compute_usage WHERE user_id = $1 AND team_id IS NULL AND created_at >= $2")
            .bind(user_id).bind(since).fetch_one(pool).await?,
    };
    Ok(used.unwrap_or(0))
}

/// Credits still to spend this month: the plan's monthly allowance less what was used, plus
/// packs bought (a team's) which carry over.  `None` = unmetered.
pub fn credits_left(monthly: Option<i64>, used: i64, extra: i64) -> Option<i64> {
    monthly.map(|m| (m - used).max(0) + extra.max(0))
}

/// What server compute costs, in credits.
pub fn credit_cost(kind: &str, seconds: f64) -> i64 {
    let per_min = match kind {
        "autoroute" => 25.0,
        "run_python" => 2.0,
        "em" => 40.0,
        "spice" => 5.0,
        _ => 5.0,
    };
    ((seconds / 60.0) * per_min).ceil().max(1.0) as i64
}

/// Before a server job: refuse it (402) when the project's team, or the person outside a
/// team, has no credits left.  Billing off: always allowed.
pub async fn check_credits(state: &AppState, user_id: i64, project_id: Option<Uuid>) -> AppResult<()> {
    if !enabled() {
        return Ok(());
    }
    let team = match project_id {
        Some(p) => crate::teams::team_of_project(&state.pool, p).await?,
        None => None,
    };
    let (monthly, extra) = match team {
        Some(t) => {
            let e = entitlements(&state.pool, t).await?;
            let extra: i64 = sqlx::query_scalar("SELECT extra_credits FROM teams WHERE id = $1").bind(t).fetch_one(&state.pool).await?;
            (e.monthly_credits, extra)
        }
        None => (allowances(Plan::Free, 1).monthly_credits, 0),
    };
    let used = credits_used(&state.pool, team, user_id).await?;
    if credits_left(monthly, used, extra) == Some(0) {
        return Err(AppError::Api(StatusCode::PAYMENT_REQUIRED, "out_of_credits",
            "this month's server compute credits are used up; the browser autorouter and everything that runs on your computer still work".into()));
    }
    Ok(())
}

/// After a server job: record what it used.  A team's bought packs pay for what goes past
/// the monthly allowance.  Never fails the job.
pub async fn record_usage(state: &AppState, user_id: i64, project_id: Option<Uuid>, kind: &str, credits: i64) {
    if !enabled() || credits <= 0 {
        return;
    }
    let res: Result<(), sqlx::Error> = async {
        let team = match project_id {
            Some(p) => crate::teams::team_of_project(&state.pool, p).await?,
            None => None,
        };
        if let Some(t) = team {
            let monthly = entitlements(&state.pool, t).await?.monthly_credits.unwrap_or(i64::MAX);
            let used = credits_used(&state.pool, Some(t), user_id).await?;
            let over = (used + credits - monthly).max(0).min(credits);
            if over > 0 {
                sqlx::query("UPDATE teams SET extra_credits = GREATEST(extra_credits - $2, 0) WHERE id = $1").bind(t).bind(over).execute(&state.pool).await?;
            }
        }
        sqlx::query("INSERT INTO compute_usage (user_id, team_id, project_id, kind, credits) VALUES ($1, $2, $3, $4, $5)")
            .bind(user_id).bind(team).bind(project_id).bind(kind).bind(credits as i32)
            .execute(&state.pool).await?;
        Ok(())
    }
    .await;
    if let Err(e) = res {
        tracing::warn!("record compute usage: {e}");
    }
}

/// Before a project joins a team: a Free team keeps to its editor limit.
pub async fn check_project_room(state: &AppState, team_id: Uuid) -> AppResult<()> {
    let e = entitlements(&state.pool, team_id).await?;
    if let Some(max) = e.max_editors {
        if editor_seats(&state.pool, team_id).await? > max {
            return Err(AppError::Api(StatusCode::PAYMENT_REQUIRED, "plan_required",
                format!("a team on the Free plan has up to {max} editors; upgrade to Team for more. Projects you own outside a team can still be shared with any number of editors for free")));
        }
    }
    Ok(())
}

/// The plan that covers a project: its team's, or (a project in no team) the owner's own Free plan.
pub async fn project_entitlements(pool: &PgPool, project_id: Uuid) -> Result<Entitlements, sqlx::Error> {
    if !enabled() {
        return Ok(unlimited());
    }
    let team: Option<Uuid> = sqlx::query_scalar("SELECT team_id FROM projects WHERE id = $1")
        .bind(project_id)
        .fetch_optional(pool)
        .await?
        .flatten();
    match team {
        Some(t) => entitlements(pool, t).await,
        None => Ok(allowances(Plan::Free, 1)),
    }
}

/// How many days back a project's kept versions show (None: all of them).  Older versions are
/// hidden, not deleted, so moving the project into a team on the Team plan brings them back.
pub async fn history_days(pool: &PgPool, project_id: Uuid) -> Result<Option<i64>, sqlx::Error> {
    Ok(project_entitlements(pool, project_id).await?.history_days)
}

/// Whose storage something counts against: a team's, or one person's projects that are in no team.
#[derive(Debug, Clone, Copy)]
pub enum Storage {
    Team(Uuid),
    Owner(i64),
}

/// Bytes in use: the newest copy of every file of the projects in `scope` (the Trash counts
/// until it empties).  History is not counted, so editing never runs anyone out of room.
pub async fn storage_used(pool: &PgPool, scope: Storage) -> Result<i64, sqlx::Error> {
    let (team, owner) = match scope {
        Storage::Team(t) => (Some(t), None),
        Storage::Owner(u) => (None, Some(u)),
    };
    sqlx::query_scalar(
        "SELECT COALESCE(SUM(COALESCE(s.size, octet_length(s.content), 0)), 0)::bigint
         FROM documents d JOIN projects p ON p.id = d.project_id
         JOIN LATERAL (SELECT size, content FROM snapshots x WHERE x.doc_id = d.id ORDER BY x.seq DESC LIMIT 1) s ON true
         WHERE ($1::uuid IS NOT NULL AND p.team_id = $1) OR ($2::bigint IS NOT NULL AND p.team_id IS NULL AND p.owner_id = $2)",
    )
    .bind(team)
    .bind(owner)
    .fetch_one(pool)
    .await
}

/// The storage a project counts against.
pub async fn storage_of_project(pool: &PgPool, project_id: Uuid) -> Result<Storage, sqlx::Error> {
    let r = sqlx::query("SELECT team_id, owner_id FROM projects WHERE id = $1").bind(project_id).fetch_one(pool).await?;
    Ok(match r.get::<Option<Uuid>, _>("team_id") {
        Some(t) => Storage::Team(t),
        None => Storage::Owner(r.get("owner_id")),
    })
}

/// Bytes the files of one project take (newest copies).
pub async fn project_bytes(pool: &PgPool, project_id: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COALESCE(SUM(COALESCE(s.size, octet_length(s.content), 0)), 0)::bigint
         FROM documents d
         JOIN LATERAL (SELECT size, content FROM snapshots x WHERE x.doc_id = d.id ORDER BY x.seq DESC LIMIT 1) s ON true
         WHERE d.project_id = $1",
    )
    .bind(project_id)
    .fetch_one(pool)
    .await
}

/// Whether `adding` more bytes fit in `scope` (402 storage_full when they do not).  Billing off: always.
pub async fn check_storage(pool: &PgPool, scope: Storage, adding: i64) -> AppResult<()> {
    if !enabled() {
        return Ok(());
    }
    let cap = match scope {
        Storage::Team(t) => entitlements(pool, t).await?.storage_bytes,
        Storage::Owner(_) => allowances(Plan::Free, 1).storage_bytes,
    };
    let Some(cap) = cap else { return Ok(()) };
    let used = storage_used(pool, scope).await?;
    if storage_full(used, adding, cap) {
        let gb = |b: i64| format!("{:.1} GB", b as f64 / GB as f64);
        let whose = match scope { Storage::Team(_) => "This team's", Storage::Owner(_) => "Your" };
        return Err(AppError::Api(StatusCode::PAYMENT_REQUIRED, "storage_full",
            format!("{whose} projects use {} of {}. Empty the Trash, delete a project, or move projects into a team on the Team plan", gb(used), gb(cap))));
    }
    Ok(())
}

pub fn storage_full(used: i64, adding: i64, cap: i64) -> bool {
    used.saturating_add(adding.max(0)) > cap || (adding == 0 && used >= cap)
}

/// The billing part of a team's page.
pub async fn summary(state: &AppState, team_id: Uuid) -> AppResult<Value> {
    let e = entitlements(&state.pool, team_id).await?;
    let seats = editor_seats(&state.pool, team_id).await?;
    let used = credits_used(&state.pool, Some(team_id), 0).await?;
    let extra: i64 = sqlx::query_scalar("SELECT extra_credits FROM teams WHERE id = $1").bind(team_id).fetch_one(&state.pool).await?;
    let sub = sqlx::query(
        "SELECT status, billing_interval, seats, current_period_end, cancel_at_period_end, past_due_since, trial_end FROM subscriptions WHERE team_id = $1",
    )
    .bind(team_id)
    .fetch_optional(&state.pool)
    .await?
    .map(|r| {
        let t = |c: &str| r.get::<Option<DateTime<Utc>>, _>(c).map(|d| d.to_rfc3339());
        json!({ "status": r.get::<String, _>("status"), "interval": r.get::<String, _>("billing_interval"),
                "seats": r.get::<i32, _>("seats"), "currentPeriodEnd": t("current_period_end"),
                "cancelAtPeriodEnd": r.get::<bool, _>("cancel_at_period_end"), "pastDueSince": t("past_due_since"), "trialEnd": t("trial_end") })
    });
    Ok(json!({
        "enabled": enabled(), "plan": e.plan.as_str(), "editorSeats": seats, "maxEditors": e.max_editors,
        "storageBytes": e.storage_bytes, "storageUsed": storage_used(&state.pool, Storage::Team(team_id)).await?, "historyDays": e.history_days,
        "credits": { "monthly": e.monthly_credits, "used": used, "extra": extra, "left": credits_left(e.monthly_credits, used, extra) },
        "features": { "audit": e.audit, "teamLibraries": e.team_libraries, "jira": e.jira, "webhooks": e.webhooks, "apiTokens": e.api_tokens },
        "subscription": sub,
    }))
}

pub async fn me(State(state): State<AppState>, AuthUser(user): AuthUser) -> AppResult<Json<Value>> {
    let e = if enabled() { allowances(Plan::Free, 1) } else { unlimited() };
    let used = credits_used(&state.pool, None, user.id).await?;
    let stored = storage_used(&state.pool, Storage::Owner(user.id)).await?;
    Ok(Json(json!({
        "enabled": enabled(), "plan": if enabled() { "free" } else { "self-hosted" },
        "storageBytes": e.storage_bytes, "storageUsed": stored, "historyDays": e.history_days,
        "credits": { "monthly": e.monthly_credits, "used": used, "left": credits_left(e.monthly_credits, used, 0) },
    })))
}

// ---- Stripe ----

struct Stripe {
    secret: String,
    api: String,
}

fn stripe() -> AppResult<Stripe> {
    if !enabled() {
        return Err(AppError::NotFound);
    }
    let secret = std::env::var("KC_STRIPE_SECRET").map_err(|_| AppError::Api(StatusCode::SERVICE_UNAVAILABLE, "billing_not_configured", "billing is not set up on this server yet".into()))?;
    let api = std::env::var("KC_STRIPE_API").unwrap_or_else(|_| "https://api.stripe.com".into());
    Ok(Stripe { secret, api: api.trim_end_matches('/').to_string() })
}

impl Stripe {
    async fn post(&self, path: &str, form: &[(String, String)]) -> AppResult<Value> {
        let res = reqwest::Client::new()
            .post(format!("{}{path}", self.api))
            .basic_auth(&self.secret, Some(""))
            .header("Stripe-Version", STRIPE_VERSION)
            .form(form)
            .send()
            .await
            .map_err(|e| AppError::Other(anyhow::anyhow!("stripe: {e}")))?;
        let status = res.status();
        let body: Value = res.json().await.map_err(|e| AppError::Other(anyhow::anyhow!("stripe: {e}")))?;
        if !status.is_success() {
            let msg = body.pointer("/error/message").and_then(Value::as_str).unwrap_or("request failed").to_string();
            tracing::warn!("stripe {path}: {status} {msg}");
            return Err(AppError::Api(StatusCode::BAD_GATEWAY, "billing_provider_error", format!("the payment provider said: {msg}")));
        }
        Ok(body)
    }
}

fn kv(k: &str, v: impl ToString) -> (String, String) {
    (k.to_string(), v.to_string())
}

fn price(var: &str) -> AppResult<String> {
    std::env::var(var).map_err(|_| AppError::Api(StatusCode::SERVICE_UNAVAILABLE, "billing_not_configured", format!("{var} is not set")))
}

fn team_page(state: &AppState, team_id: Uuid) -> String {
    format!("{}/teams/{team_id}", state.cfg.site_url.trim_end_matches('/'))
}

async fn customer_of(pool: &PgPool, team_id: Uuid) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT customer_id FROM subscriptions WHERE team_id = $1").bind(team_id).fetch_optional(pool).await
}

#[derive(Deserialize)]
pub struct CheckoutBody {
    #[serde(default)]
    pub interval: Option<String>,
}

pub async fn checkout(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<CheckoutBody>) -> AppResult<Json<Value>> {
    let s = stripe()?;
    crate::teams::require(&state.pool, id, user.id, TeamRole::Admin).await?;
    if has_live_subscription(&state.pool, id).await? {
        return Err(AppError::Api(StatusCode::CONFLICT, "already_subscribed", "the team has a subscription; change it under Manage subscription".into()));
    }
    let interval = b.interval.unwrap_or_else(|| "year".into());
    let price = match interval.as_str() {
        "month" => price("KC_STRIPE_PRICE_MONTH")?,
        "year" => price("KC_STRIPE_PRICE_YEAR")?,
        _ => return Err(AppError::BadRequest("interval is month or year".into())),
    };
    let seats = editor_seats(&state.pool, id).await?.max(1);
    // One trial per team.
    let had_one = customer_of(&state.pool, id).await?.is_some();
    let page = team_page(&state, id);
    let mut form = vec![
        kv("mode", "subscription"),
        kv("line_items[0][price]", &price),
        kv("line_items[0][quantity]", seats),
        kv("client_reference_id", id),
        kv("subscription_data[metadata][team_id]", id),
        kv("metadata[team_id]", id),
        kv("allow_promotion_codes", "true"),
        kv("billing_address_collection", "required"),
        kv("success_url", format!("{page}?billing=done")),
        kv("cancel_url", format!("{page}?billing=cancelled")),
    ];
    tax_fields(&mut form, true);
    if !had_one {
        form.push(kv("subscription_data[trial_period_days]", TRIAL_DAYS));
    }
    match customer_of(&state.pool, id).await? {
        Some(c) => {
            form.push(kv("customer", c));
            // Managed Payments updates the customer's name and address itself.
            if !managed() {
                form.push(kv("customer_update[address]", "auto"));
                form.push(kv("customer_update[name]", "auto"));
            }
        }
        None => {
            if let Some(e) = &user.email {
                form.push(kv("customer_email", e));
            }
        }
    }
    let session = s.post("/v1/checkout/sessions", &form).await?;
    crate::teams::audit(&state.pool, id, Some(user.id), "billing.checkout", &interval, json!({ "seats": seats })).await;
    Ok(Json(json!({ "url": session.get("url") })))
}

pub async fn portal(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let s = stripe()?;
    crate::teams::require(&state.pool, id, user.id, TeamRole::Admin).await?;
    let customer = customer_of(&state.pool, id).await?.ok_or_else(|| AppError::BadRequest("the team has no subscription yet".into()))?;
    let session = s.post("/v1/billing_portal/sessions", &[kv("customer", customer), kv("return_url", team_page(&state, id))]).await?;
    Ok(Json(json!({ "url": session.get("url") })))
}

#[derive(Deserialize)]
pub struct CreditsBody {
    pub packs: i64,
}

pub async fn buy_credits(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<CreditsBody>) -> AppResult<Json<Value>> {
    let s = stripe()?;
    crate::teams::require(&state.pool, id, user.id, TeamRole::Admin).await?;
    if !(1..=100).contains(&b.packs) {
        return Err(AppError::BadRequest("buy between 1 and 100 packs".into()));
    }
    let page = team_page(&state, id);
    let mut form = vec![
        kv("mode", "payment"),
        kv("line_items[0][price]", price("KC_STRIPE_PRICE_CREDITS")?),
        kv("line_items[0][quantity]", b.packs),
        kv("client_reference_id", id),
        kv("metadata[team_id]", id),
        kv("metadata[credit_packs]", b.packs),
        kv("success_url", format!("{page}?billing=credits")),
        kv("cancel_url", format!("{page}?billing=cancelled")),
    ];
    tax_fields(&mut form, false);
    if let Some(c) = customer_of(&state.pool, id).await? {
        form.push(kv("customer", c));
    }
    let session = s.post("/v1/checkout/sessions", &form).await?;
    Ok(Json(json!({ "url": session.get("url") })))
}

/// Bring the subscription's quantity up to the team's editor seats.  Adding editors is
/// charged at once (prorated); fewer editors take effect at renewal.  Never fails the
/// membership change that called it.
pub async fn sync_seats(state: &AppState, team_id: Uuid) {
    if !enabled() {
        return;
    }
    let res: AppResult<()> = async {
        let Some(r) = sqlx::query("SELECT item_id, seats FROM subscriptions WHERE team_id = $1 AND status IN ('active', 'trialing', 'past_due')")
            .bind(team_id).fetch_optional(&state.pool).await? else { return Ok(()) };
        let Some(item) = r.get::<Option<String>, _>("item_id") else { return Ok(()) };
        let now = editor_seats(&state.pool, team_id).await?.max(1);
        let paid = r.get::<i32, _>("seats") as i64;
        if now == paid {
            return Ok(());
        }
        let s = stripe()?;
        let proration = if now > paid { "always_invoice" } else { "none" };
        s.post(&format!("/v1/subscription_items/{item}"), &[kv("quantity", now), kv("proration_behavior", proration)]).await?;
        sqlx::query("UPDATE subscriptions SET seats = $2, updated_at = now() WHERE team_id = $1").bind(team_id).bind(now as i32).execute(&state.pool).await?;
        crate::teams::audit(&state.pool, team_id, None, "billing.seats", "", json!({ "from": paid, "to": now })).await;
        Ok(())
    }
    .await;
    if let Err(e) = res {
        tracing::warn!("sync seats for team {team_id}: {e}");
    }
}

/// Check a `Stripe-Signature` header (`t=…,v1=…[,v1=…]`) over the raw body.
pub fn verify_signature(header: &str, body: &[u8], secret: &str, now: i64) -> Result<(), &'static str> {
    use hmac::{Hmac, Mac};
    let mut t: Option<i64> = None;
    let mut sigs = vec![];
    for part in header.split(',') {
        match part.trim().split_once('=') {
            Some(("t", v)) => t = v.parse().ok(),
            Some(("v1", v)) => sigs.push(v.to_string()),
            _ => {}
        }
    }
    let t = t.ok_or("no timestamp")?;
    if (now - t).abs() > SIGNATURE_TOLERANCE_SECS {
        return Err("timestamp outside the tolerance");
    }
    for sig in sigs {
        let Ok(want) = hex_decode(&sig) else { continue };
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| "bad secret")?;
        mac.update(t.to_string().as_bytes());
        mac.update(b".");
        mac.update(body);
        if mac.verify_slice(&want).is_ok() {
            return Ok(());
        }
    }
    Err("no matching signature")
}

fn hex_decode(s: &str) -> Result<Vec<u8>, ()> {
    if s.len() % 2 != 0 {
        return Err(());
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|_| ())).collect()
}

/// What a subscription object says, as the `subscriptions` row keeps it.
#[derive(Debug, PartialEq)]
pub struct SubFacts {
    pub team_id: Option<Uuid>,
    pub customer: String,
    pub id: String,
    pub item: Option<String>,
    pub status: String,
    pub interval: String,
    pub seats: i64,
    pub period_end: Option<DateTime<Utc>>,
    pub cancel_at_period_end: bool,
    pub trial_end: Option<DateTime<Utc>>,
}

pub fn subscription_facts(o: &Value) -> Option<SubFacts> {
    let ts = |v: Option<&Value>| v.and_then(Value::as_i64).and_then(|s| DateTime::<Utc>::from_timestamp(s, 0));
    let item = o.pointer("/items/data/0");
    Some(SubFacts {
        team_id: o.pointer("/metadata/team_id").and_then(Value::as_str).and_then(|s| s.parse().ok()),
        customer: o.get("customer").and_then(Value::as_str)?.to_string(),
        id: o.get("id").and_then(Value::as_str)?.to_string(),
        item: item.and_then(|i| i.get("id")).and_then(Value::as_str).map(str::to_string),
        status: o.get("status").and_then(Value::as_str)?.to_string(),
        interval: item.and_then(|i| i.pointer("/price/recurring/interval")).and_then(Value::as_str).unwrap_or("year").to_string(),
        seats: item.and_then(|i| i.get("quantity")).and_then(Value::as_i64).unwrap_or(1),
        // Newer API versions keep the period on the item.
        period_end: ts(o.get("current_period_end")).or_else(|| ts(item.and_then(|i| i.get("current_period_end")))),
        cancel_at_period_end: o.get("cancel_at_period_end").and_then(Value::as_bool).unwrap_or(false),
        trial_end: ts(o.get("trial_end")),
    })
}

async fn apply_subscription(pool: &PgPool, f: &SubFacts) -> Result<Option<Uuid>, sqlx::Error> {
    let team = match f.team_id {
        Some(t) => Some(t),
        None => sqlx::query_scalar("SELECT team_id FROM subscriptions WHERE provider = 'stripe' AND customer_id = $1").bind(&f.customer).fetch_optional(pool).await?,
    };
    let Some(team) = team else {
        tracing::warn!("stripe subscription {} has no team", f.id);
        return Ok(None);
    };
    let interval = if f.interval == "month" { "month" } else { "year" };
    sqlx::query(
        "INSERT INTO subscriptions (team_id, customer_id, subscription_id, item_id, status, billing_interval, seats, current_period_end,
                                    cancel_at_period_end, trial_end, past_due_since)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $5 = 'past_due' THEN now() END)
         ON CONFLICT (team_id) DO UPDATE SET
            customer_id = EXCLUDED.customer_id, subscription_id = EXCLUDED.subscription_id, item_id = EXCLUDED.item_id,
            status = EXCLUDED.status, billing_interval = EXCLUDED.billing_interval, seats = EXCLUDED.seats,
            current_period_end = EXCLUDED.current_period_end, cancel_at_period_end = EXCLUDED.cancel_at_period_end,
            trial_end = EXCLUDED.trial_end,
            past_due_since = CASE WHEN EXCLUDED.status = 'past_due' THEN COALESCE(subscriptions.past_due_since, now()) END,
            updated_at = now()",
    )
    .bind(team)
    .bind(&f.customer)
    .bind(&f.id)
    .bind(&f.item)
    .bind(&f.status)
    .bind(interval)
    .bind(f.seats as i32)
    .bind(f.period_end)
    .bind(f.cancel_at_period_end)
    .bind(f.trial_end)
    .execute(pool)
    .await?;
    Ok(Some(team))
}

pub async fn webhook(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> AppResult<Json<Value>> {
    if !enabled() {
        return Err(AppError::NotFound);
    }
    let secret = std::env::var("KC_STRIPE_WEBHOOK_SECRET").map_err(|_| AppError::NotFound)?;
    let sig = headers.get("stripe-signature").and_then(|v| v.to_str().ok()).ok_or(AppError::BadRequest("no signature".into()))?;
    verify_signature(sig, &body, &secret, Utc::now().timestamp()).map_err(|e| AppError::BadRequest(format!("signature: {e}")))?;
    let ev: Value = serde_json::from_slice(&body).map_err(|_| AppError::BadRequest("not JSON".into()))?;
    let id = ev.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    let kind = ev.get("type").and_then(Value::as_str).unwrap_or_default().to_string();
    let fresh = sqlx::query("INSERT INTO billing_events (id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING")
        .bind(&id).bind(&kind).execute(&state.pool).await?.rows_affected() == 1;
    if !fresh {
        return Ok(Json(json!({ "ok": true, "duplicate": true })));
    }
    let obj = ev.pointer("/data/object").cloned().unwrap_or(Value::Null);
    let res: Result<(), sqlx::Error> = async {
        match kind.as_str() {
            "checkout.session.completed" => {
                let team: Option<Uuid> = obj.get("client_reference_id").and_then(Value::as_str).and_then(|s| s.parse().ok());
                let customer = obj.get("customer").and_then(Value::as_str);
                let packs = obj.pointer("/metadata/credit_packs").and_then(Value::as_str).and_then(|s| s.parse::<i64>().ok());
                if let (Some(t), Some(packs)) = (team, packs) {
                    if obj.get("payment_status").and_then(Value::as_str) == Some("paid") {
                        sqlx::query("UPDATE teams SET extra_credits = extra_credits + $2 WHERE id = $1").bind(t).bind(packs * CREDITS_PER_PACK).execute(&state.pool).await?;
                        crate::teams::audit(&state.pool, t, None, "billing.credits", "", json!({ "credits": packs * CREDITS_PER_PACK })).await;
                    }
                } else if let (Some(t), Some(c)) = (team, customer) {
                    // The subscription events carry the details; this links the customer early.
                    sqlx::query("INSERT INTO subscriptions (team_id, customer_id) VALUES ($1, $2) ON CONFLICT (team_id) DO UPDATE SET customer_id = EXCLUDED.customer_id")
                        .bind(t).bind(c).execute(&state.pool).await?;
                }
            }
            "customer.subscription.created" | "customer.subscription.updated" | "customer.subscription.deleted"
            | "customer.subscription.paused" | "customer.subscription.resumed" => {
                if let Some(f) = subscription_facts(&obj) {
                    if let Some(t) = apply_subscription(&state.pool, &f).await? {
                        crate::teams::audit(&state.pool, t, None, "billing.subscription", &f.status, json!({ "seats": f.seats, "interval": f.interval })).await;
                        state.access_changed();
                    }
                }
            }
            "invoice.payment_failed" => {
                if let Some(c) = obj.get("customer").and_then(Value::as_str) {
                    sqlx::query("UPDATE subscriptions SET past_due_since = COALESCE(past_due_since, now()) WHERE provider = 'stripe' AND customer_id = $1")
                        .bind(c).execute(&state.pool).await?;
                }
            }
            "invoice.paid" => {
                if let Some(c) = obj.get("customer").and_then(Value::as_str) {
                    sqlx::query("UPDATE subscriptions SET past_due_since = NULL WHERE provider = 'stripe' AND customer_id = $1").bind(c).execute(&state.pool).await?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    .await;
    if let Err(e) = res {
        // Let Stripe deliver it again.
        sqlx::query("DELETE FROM billing_events WHERE id = $1").bind(&id).execute(&state.pool).await.ok();
        return Err(e.into());
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_room() {
        assert!(!storage_full(0, 10, 100));
        assert!(!storage_full(90, 10, 100));
        assert!(storage_full(90, 11, 100));
        assert!(storage_full(100, 0, 100));
        assert!(!storage_full(99, 0, 100));
    }

    fn sign(secret: &str, t: i64, body: &str) -> String {
        use hmac::{Hmac, Mac};
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{t}.{body}").as_bytes());
        mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn signatures() {
        let body = r#"{"id":"evt_1"}"#;
        let sig = sign("whsec_x", 1000, body);
        assert!(verify_signature(&format!("t=1000,v1={sig}"), body.as_bytes(), "whsec_x", 1100).is_ok());
        assert!(verify_signature(&format!("t=1000,v1=00,v1={sig}"), body.as_bytes(), "whsec_x", 1100).is_ok());
        assert!(verify_signature(&format!("t=1000,v1={sig}"), body.as_bytes(), "whsec_y", 1100).is_err());
        assert!(verify_signature(&format!("t=1000,v1={sig}"), b"{}", "whsec_x", 1100).is_err());
        assert!(verify_signature(&format!("t=1000,v1={sig}"), body.as_bytes(), "whsec_x", 2000).is_err());
        assert!(verify_signature("v1=abc", body.as_bytes(), "whsec_x", 1000).is_err());
    }

    #[test]
    fn plans_and_allowances() {
        let free = allowances(Plan::Free, 5);
        assert_eq!(free.storage_bytes, Some(2 * GB));
        assert_eq!(free.history_days, Some(90));
        assert_eq!(free.monthly_credits, Some(500));
        assert!(!free.audit);
        let team = allowances(Plan::Team, 4);
        assert_eq!(team.storage_bytes, Some(90 * GB));
        assert_eq!(team.monthly_credits, Some(12_000));
        assert_eq!(team.history_days, None);
        assert!(team.audit && team.jira && team.team_libraries);
        assert!(!team.webhooks && !team.api_tokens && !free.webhooks && !free.api_tokens);
        let ent = allowances(Plan::Enterprise, 4);
        assert!(ent.webhooks && ent.api_tokens && ent.audit && ent.storage_bytes == team.storage_bytes);
        assert!(unlimited().webhooks && unlimited().api_tokens);
        assert_eq!(unlimited().monthly_credits, None);
    }

    #[test]
    fn status_to_plan() {
        let now = Utc::now();
        assert_eq!(plan_for_status("active", None, now), Plan::Team);
        assert_eq!(plan_for_status("trialing", None, now), Plan::Team);
        assert_eq!(plan_for_status("past_due", Some(now - chrono::Duration::days(3)), now), Plan::Team);
        assert_eq!(plan_for_status("past_due", Some(now - chrono::Duration::days(15)), now), Plan::Free);
        assert_eq!(plan_for_status("canceled", None, now), Plan::Free);
        assert_eq!(plan_for_status("incomplete", None, now), Plan::Free);
    }

    #[test]
    fn credits() {
        assert_eq!(credits_left(Some(500), 100, 0), Some(400));
        assert_eq!(credits_left(Some(500), 900, 0), Some(0));
        assert_eq!(credits_left(Some(500), 900, 1000), Some(1000));
        assert_eq!(credits_left(None, 900, 0), None);
        assert_eq!(credit_cost("autoroute", 60.0), 25);
        assert_eq!(credit_cost("run_python", 1.0), 1);
        assert_eq!(credit_cost("em", 90.0), 60);
    }

    #[test]
    fn reads_a_subscription() {
        let o = json!({
            "id": "sub_1", "customer": "cus_1", "status": "trialing", "cancel_at_period_end": false, "trial_end": 1767225600,
            "metadata": { "team_id": "00000000-0000-0000-0000-000000000001" },
            "items": { "data": [{ "id": "si_1", "quantity": 7, "current_period_end": 1798761600,
                                   "price": { "recurring": { "interval": "month" } } }] }
        });
        let f = subscription_facts(&o).unwrap();
        assert_eq!(f.team_id, Some("00000000-0000-0000-0000-000000000001".parse().unwrap()));
        assert_eq!((f.item.as_deref(), f.seats, f.interval.as_str(), f.status.as_str()), (Some("si_1"), 7, "month", "trialing"));
        assert!(f.period_end.is_some() && f.trial_end.is_some());
        assert!(subscription_facts(&json!({ "id": "sub_1" })).is_none());
    }
}
