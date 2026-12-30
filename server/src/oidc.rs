//! Sign in with Google or Microsoft (OpenID Connect, authorization-code flow), beside GitHub.
//!
//! - `GET /signin?next=` — the sign-in choice.  With no Google or Microsoft app configured it goes
//!   straight to GitHub, as before.
//! - `GET /auth/{google|microsoft}/login?next=&origin=&desktop=` and `/auth/{provider}/callback`.
//!
//! Configured by `KC_GOOGLE_CLIENT_ID` + `KC_GOOGLE_CLIENT_SECRET` and `KC_MICROSOFT_CLIENT_ID` +
//! `KC_MICROSOFT_CLIENT_SECRET` (`KC_MICROSOFT_TENANT`, default `common`).  The redirect URI to
//! register with the provider is `{PUBLIC_URL}/auth/{provider}/callback`.
//!
//! The person is read from the provider's userinfo endpoint with the access token the token
//! endpoint gave this server over TLS for its own client secret (OpenID Connect Core 3.1.3.7
//! allows TLS in place of checking the id_token's signature in this flow).
//!
//! Accounts: an identity (provider, subject) belongs to one Junction account.  The first sign-in
//! joins the account that already has the same email only when the provider vouches for that
//! email: Google's `email_verified`.  Microsoft's `email` claim is not verified for every account
//! type, so it never joins an existing account (and counts for invites) unless the operator sets
//! `KC_MICROSOFT_TRUST_EMAIL=1` (a single-tenant set-up).  Otherwise a new account is made, with a
//! login GitHub could never hand out (it has an underscore) and a placeholder `github_id` from a
//! negative sequence (migration 0294).
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use serde::Deserialize;
use sqlx::{PgPool, Row};

use crate::auth::{self, PendingDesktop, PendingLogin};
use crate::error::{AppError, AppResult};
use crate::persist::{self, User};
use crate::AppState;

const STATE_COOKIE: &str = "kc_oidc_state";
const KIND_PICK: &str = "desktop_pick";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Google,
    Microsoft,
}

impl Provider {
    pub fn parse(s: &str) -> Option<Provider> {
        match s {
            "google" => Some(Provider::Google),
            "microsoft" => Some(Provider::Microsoft),
            _ => None,
        }
    }
    pub fn id(self) -> &'static str {
        match self {
            Provider::Google => "google",
            Provider::Microsoft => "microsoft",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Provider::Google => "Google",
            Provider::Microsoft => "Microsoft",
        }
    }
    fn env(self) -> &'static str {
        match self {
            Provider::Google => "GOOGLE",
            Provider::Microsoft => "MICROSOFT",
        }
    }
    /// The app's client id and secret, when the operator configured this provider.
    pub fn creds(self) -> Option<(String, String)> {
        let get = |k: &str| std::env::var(format!("KC_{}_{k}", self.env())).ok().filter(|v| !v.is_empty());
        Some((get("CLIENT_ID")?, get("CLIENT_SECRET")?))
    }
    /// authorize, token and userinfo URLs.  `KC_{P}_OIDC_BASE` points all three at one test server.
    fn endpoints(self) -> (String, String, String) {
        if let Ok(base) = std::env::var(format!("KC_{}_OIDC_BASE", self.env())) {
            let b = base.trim_end_matches('/');
            return (format!("{b}/authorize"), format!("{b}/token"), format!("{b}/userinfo"));
        }
        match self {
            Provider::Google => (
                "https://accounts.google.com/o/oauth2/v2/auth".into(),
                "https://oauth2.googleapis.com/token".into(),
                "https://openidconnect.googleapis.com/v1/userinfo".into(),
            ),
            Provider::Microsoft => {
                let tenant = std::env::var("KC_MICROSOFT_TENANT").ok().filter(|t| !t.is_empty()).unwrap_or_else(|| "common".into());
                (
                    format!("https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize"),
                    format!("https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"),
                    "https://graph.microsoft.com/oidc/userinfo".into(),
                )
            }
        }
    }
    /// Whether this provider's email claim may be trusted as the person's own.
    fn trusts_email(self, email_verified: Option<bool>) -> bool {
        match self {
            Provider::Google => email_verified == Some(true),
            Provider::Microsoft => std::env::var("KC_MICROSOFT_TRUST_EMAIL").map(|v| v == "1").unwrap_or(false),
        }
    }
}

/// The providers this server can sign people in with, besides GitHub.
pub fn configured() -> Vec<Provider> {
    [Provider::Google, Provider::Microsoft].into_iter().filter(|p| p.creds().is_some()).collect()
}

fn provider_of(name: &str) -> AppResult<(Provider, String, String)> {
    let p = Provider::parse(name).ok_or(AppError::NotFound)?;
    let (id, secret) = p.creds().ok_or(AppError::AuthNotConfigured)?;
    Ok((p, id, secret))
}

// ---------- the sign-in choice ----------

#[derive(Deserialize)]
pub struct SigninQuery {
    pub next: Option<String>,
}

pub async fn signin(State(state): State<AppState>, Query(q): Query<SigninQuery>) -> Response {
    let next = auth::sanitize_next(q.next.as_deref());
    let others = configured();
    if others.is_empty() {
        return Redirect::to(&format!("/auth/github/login?next={}", auth::urlencode(&next))).into_response();
    }
    let q = format!("next={}", auth::urlencode(&next));
    Html(choice_page(&state, &q, &others, "Sign in to Junction", "Use the account you work with. Projects, teams and invites follow the account, whichever you pick.")).into_response()
}

/// The desktop app's sign-in, when there is more than GitHub to choose from: the PKCE request is
/// parked under a one-time ticket the chosen provider's login picks up.
pub(crate) async fn desktop_choice(state: &AppState, desktop: PendingDesktop) -> AppResult<Response> {
    let ticket = auth::random_token();
    auth::pending_put(state, KIND_PICK, &ticket, &desktop).await?;
    let q = format!("desktop={}", auth::urlencode(&ticket));
    let (title, app) = match auth::app_name(desktop.app.as_deref()).map(|n| crate::pages::esc(&n)) {
        Some(name) => (format!("Sign in to Junction from {name}"), name),
        None => ("Sign in to the desktop app".into(), "The app".into()),
    };
    let blurb = format!("Pick the account you use on the web. {app} on this computer asks you to allow it next.");
    Ok(Html(choice_page(state, &q, &configured(), &title, &blurb)).into_response())
}

pub(crate) async fn take_desktop_ticket(state: &AppState, ticket: &str) -> AppResult<PendingDesktop> {
    auth::pending_take::<PendingDesktop>(state, KIND_PICK, ticket)
        .await?
        .ok_or_else(|| AppError::BadRequest("that sign-in link has expired; start again from the app".into()))
}

fn choice_page(state: &AppState, query: &str, others: &[Provider], title: &str, blurb: &str) -> String {
    let github = state.cfg.github_client_id.is_some();
    let mut buttons = String::new();
    if github {
        buttons.push_str(&format!(r#"<a class="btn signin" id="signinGithub" href="/auth/github/login?{query}">Continue with GitHub</a>"#));
    }
    for p in others {
        buttons.push_str(&format!(r#"<a class="btn signin" id="signin{label}" href="/auth/{id}/login?{query}">Continue with {label}</a>"#, id = p.id(), label = p.label()));
    }
    format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} — Junction</title>{style}<style>.signin{{display:block;text-align:center;margin:8px 0;padding:10px}}.choices{{margin:18px 0 6px}}</style></head><body>
<div class="dialog">
  <div class="titlebar"><span class="mark">{mark}</span>{title}</div>
  <div class="body">
    <h1>{title}</h1>
    <p>{blurb}</p>
    <div class="choices">{buttons}</div>
    <p class="muted">GitHub is also what GitHub sync uses; you can connect it later from any account.</p>
  </div>
</div></body></html>"#,
        title = crate::pages::esc(title),
        blurb = crate::pages::esc(blurb),
        style = crate::pages::STYLE,
        mark = crate::pages::MARK,
    )
}

// ---------- the flow ----------

#[derive(Deserialize)]
pub struct LoginQuery {
    pub next: Option<String>,
    pub origin: Option<String>,
    pub desktop: Option<String>,
}

pub async fn login(
    State(state): State<AppState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    Query(q): Query<LoginQuery>,
) -> AppResult<Response> {
    let (p, client_id, _) = provider_of(&name)?;
    let next = auth::sanitize_next(q.next.as_deref());
    let canonical = state.cfg.public_url.trim_end_matches('/');
    // As for GitHub: the callback and the state cookie live on public_url, so a flow started on
    // another allowed host goes there and the session is handed back afterwards.
    if q.origin.is_none() && q.desktop.is_none() {
        if let Some(here) = auth::request_origin(&headers) {
            if here != canonical && auth::is_allowed_origin(&state, &here) {
                return Ok(Redirect::to(&format!("{canonical}/auth/{}/login?next={}&origin={}", p.id(), auth::urlencode(&next), auth::urlencode(&here))).into_response());
            }
        }
    }
    let return_origin =
        q.origin.as_deref().map(|o| o.trim_end_matches('/')).filter(|o| *o != canonical && auth::is_allowed_origin(&state, o)).map(str::to_string);
    let desktop = match q.desktop.as_deref() {
        Some(t) => Some(take_desktop_ticket(&state, t).await?),
        None => None,
    };
    let oauth_state = auth::random_token();
    auth::pending_put(&state, &kind(p), &oauth_state, &PendingLogin { next, desktop, return_origin, connect: None }).await?;
    let (authorize, _, _) = p.endpoints();
    let url = format!(
        "{authorize}?client_id={}&redirect_uri={}&response_type=code&scope={}&state={}&prompt=select_account",
        auth::urlencode(&client_id),
        auth::urlencode(&callback_url(&state, p)),
        auth::urlencode("openid email profile"),
        auth::urlencode(&oauth_state),
    );
    let cookie = Cookie::build((STATE_COOKIE, oauth_state))
        .path("/auth")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(state.cfg.public_url.starts_with("https://"))
        .build();
    Ok((CookieJar::new().add(cookie), Redirect::to(&url)).into_response())
}

fn kind(p: Provider) -> String {
    format!("login:{}", p.id())
}

fn callback_url(state: &AppState, p: Provider) -> String {
    format!("{}/auth/{}/callback", state.cfg.public_url.trim_end_matches('/'), p.id())
}

#[derive(Deserialize)]
pub struct CallbackQuery {
    pub code: Option<String>,
    pub state: String,
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
}

#[derive(Deserialize, Debug)]
pub struct UserInfo {
    pub sub: String,
    pub email: Option<String>,
    pub email_verified: Option<bool>,
    pub name: Option<String>,
    pub picture: Option<String>,
}

pub async fn callback(
    State(state): State<AppState>,
    Path(name): Path<String>,
    Query(q): Query<CallbackQuery>,
    jar: CookieJar,
) -> AppResult<Response> {
    let (p, client_id, secret) = provider_of(&name)?;
    if jar.get(STATE_COOKIE).map(|c| c.value()) != Some(q.state.as_str()) {
        return Err(AppError::BadRequest("oauth state mismatch".into()));
    }
    let jar = jar.remove(Cookie::build((STATE_COOKIE, "")).path("/auth").build());
    let pending: PendingLogin = auth::pending_take(&state, &kind(p), &q.state)
        .await?
        .ok_or_else(|| AppError::BadRequest("unknown or expired sign-in; try again".into()))?;
    if let Some(e) = q.error {
        // The person said no, or the provider refused: back to where they were, signed out.
        tracing::info!("{} sign-in not completed: {e}", p.label());
        return Ok((jar, Redirect::to(&pending.next)).into_response());
    }
    let code = q.code.ok_or_else(|| AppError::BadRequest("no authorization code".into()))?;
    let (_, token_url, userinfo_url) = p.endpoints();
    let http = reqwest::Client::new();
    let redirect = callback_url(&state, p);
    let token: TokenResponse = http
        .post(&token_url)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("client_id", client_id.as_str()),
            ("client_secret", secret.as_str()),
        ])
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("{} token exchange failed: {e}", p.label()))?
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("{} token response invalid: {e}", p.label()))?;
    let access = token.access_token.ok_or_else(|| AppError::BadRequest(format!("{} rejected the authorization code", p.label())))?;
    let resp = http
        .get(&userinfo_url)
        .bearer_auth(&access)
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("{} userinfo failed: {e}", p.label()))?;
    if !resp.status().is_success() {
        return Err(anyhow::anyhow!("{} userinfo answered {}", p.label(), resp.status()).into());
    }
    let info: UserInfo = resp.json().await.map_err(|e| anyhow::anyhow!("{} userinfo invalid: {e}", p.label()))?;
    if info.sub.is_empty() {
        return Err(AppError::BadRequest(format!("{} did not say who signed in", p.label())));
    }
    let trusted = p.trusts_email(info.email_verified);
    let user = account_for(&state.pool, p, &info, trusted).await?;
    if trusted {
        if let Some(e) = info.email.as_deref() {
            persist::fill_pending_grants(&state.pool, user.id, &user.login, &[e.to_string()]).await?;
        }
    }
    crate::demo::ensure_quietly(&state, user.id).await;
    let resp = auth::finish_login_checked(&state, jar, user, pending).await?;
    Ok(resp)
}

/// The account an identity signs in to: the one it already belongs to, the one with the same email
/// (only when that email is `trusted`), or a new one.
pub async fn account_for(pool: &PgPool, p: Provider, info: &UserInfo, trusted: bool) -> AppResult<User> {
    account_for_provider(pool, p.id(), info, trusted).await
}

/// The same for any identity provider id (`google`, `microsoft`, `saml:<connection>`, `scim`).
pub async fn account_for_provider(pool: &PgPool, provider: &str, info: &UserInfo, trusted: bool) -> AppResult<User> {
    let known: Option<i64> = sqlx::query_scalar("SELECT user_id FROM user_identities WHERE provider = $1 AND subject = $2")
        .bind(provider)
        .bind(&info.sub)
        .fetch_optional(pool)
        .await?;
    if let Some(id) = known {
        sqlx::query("UPDATE user_identities SET email = $3, last_seen_at = now() WHERE provider = $1 AND subject = $2")
            .bind(provider)
            .bind(&info.sub)
            .bind(info.email.as_deref())
            .execute(pool)
            .await?;
        return persist::get_user(pool, id).await?.ok_or(AppError::NotFound);
    }
    let email = info.email.as_deref().map(str::trim).filter(|e| e.contains('@'));
    let mut tx = pool.begin().await?;
    let existing: Option<i64> = match (email, trusted) {
        (Some(e), true) => {
            let ids: Vec<i64> = sqlx::query_scalar("SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 2").bind(e).fetch_all(&mut *tx).await?;
            if ids.len() == 1 { Some(ids[0]) } else { None }
        }
        _ => None,
    };
    let user_id = match existing {
        Some(id) => id,
        None => {
            let base = login_with(email, info.name.as_deref(), suffix_of(provider));
            let mut login = base.clone();
            for n in 2.. {
                let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE lower(login) = lower($1))").bind(&login).fetch_one(&mut *tx).await?;
                if !taken {
                    break;
                }
                login = format!("{base}{n}");
            }
            let row = sqlx::query(
                "INSERT INTO users (github_id, login, name, email, avatar_url, demo_seeded)
                 VALUES (nextval('oidc_user_github_id'), $1, $2, $3, $4, false) RETURNING id",
            )
            .bind(&login)
            .bind(info.name.as_deref())
            .bind(if trusted { email } else { None })
            .bind(info.picture.as_deref())
            .fetch_one(&mut *tx)
            .await?;
            row.get::<i64, _>("id")
        }
    };
    sqlx::query("INSERT INTO user_identities (provider, subject, user_id, email) VALUES ($1, $2, $3, $4)")
        .bind(provider)
        .bind(&info.sub)
        .bind(user_id)
        .bind(email)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    persist::get_user(pool, user_id).await?.ok_or(AppError::NotFound)
}

#[cfg(test)]
/// A login for a new account: the email's name part (or the person's name), lower case, letters,
/// digits, dots and dashes, ending `_g` or `_ms` so it can never be a GitHub username.
pub fn login_base(email: Option<&str>, name: Option<&str>, p: Provider) -> String {
    login_with(email, name, if p == Provider::Google { "g" } else { "ms" })
}

fn suffix_of(provider: &str) -> &'static str {
    match provider {
        "google" => "g",
        "microsoft" => "ms",
        _ => "sso",
    }
}

fn login_with(email: Option<&str>, name: Option<&str>, suffix: &str) -> String {
    let raw = email.and_then(|e| e.split('@').next()).filter(|s| !s.is_empty()).or(name).unwrap_or("user");
    let mut s: String = raw
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' })
        .collect();
    s = s.trim_matches(|c| c == '-' || c == '.').chars().take(30).collect();
    if s.is_empty() {
        s = "user".into();
    }
    format!("{s}_{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logins_never_look_like_github_ones() {
        assert_eq!(login_base(Some("Jane.Doe@acme.com"), None, Provider::Google), "jane.doe_g");
        assert_eq!(login_base(Some("a+b@x.org"), None, Provider::Microsoft), "a-b_ms");
        assert_eq!(login_base(None, Some("Zoë Q"), Provider::Google), "zo--q_g");
        assert_eq!(login_base(Some("@x"), None, Provider::Google), "user_g");
        assert!(login_base(Some("x@y"), None, Provider::Google).contains('_'));
    }

    #[test]
    fn microsoft_email_is_not_trusted_by_default() {
        assert!(Provider::Google.trusts_email(Some(true)));
        assert!(!Provider::Google.trusts_email(Some(false)));
        assert!(!Provider::Google.trusts_email(None));
        if std::env::var("KC_MICROSOFT_TRUST_EMAIL").is_err() {
            assert!(!Provider::Microsoft.trusts_email(Some(true)));
        }
    }
}
