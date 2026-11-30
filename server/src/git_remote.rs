//! Sync an online project with a repository on any git host, over SSH or HTTPS (forum request "git over SSH / any
//! host": GitLab, Gitea, Forgejo, Bitbucket, Azure DevOps, a self-hosted server).  The GitHub sync (github.rs) goes
//! through GitHub's API; this one speaks git itself, with the `git` and `ssh` the server image has, so it works with
//! whatever host answers a git URL.  Same rules as the GitHub sync: one folder of one branch per project, files are
//! compared by their git blob id against the last time the two sides agreed, a push commits only what changed online
//! (never forced: a branch that moved has to be pulled first), and a pull merges a file both sides changed item by item.
//!
//! Authentication:
//! - `ssh`: the server makes an ed25519 deploy key for the project; the person adds its public half to the
//!   repository (with write access to push).  The host's key is pinned on the first connection.
//! - `https`: a user name and an access token (GitLab / Gitea / Bitbucket personal or project tokens).
//! - `none`: a public repository, pull only.
//!
//! - `GET    /api/projects/{id}/git-remote`         the link (url, branch, folder, auth, public key) or `{linked: false}`
//! - `PUT    /api/projects/{id}/git-remote`         `{url, branch?, subdir?, auth, username?, token?, new_key?}` links it
//! - `DELETE /api/projects/{id}/git-remote`         unlinks it
//! - `POST   /api/projects/{id}/git-remote/status`  fetches and compares: `{head, files: [{path, change, detail}]}`
//! - `POST   /api/projects/{id}/git-remote/push`    `{message?, paths?}` commits and pushes what changed online
//! - `POST   /api/projects/{id}/git-remote/pull`    `{paths?, resolve: {path: online|remote|merge}, force?}`

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path as FsPath, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::github::{access, blob_sha, classify, freshen, keep_removed, local_files, require_editor, seal, snapshot_file, unseal_str, Change, Op};
use crate::http::{doc_type_for, MAX_FILES, MAX_FILE_BYTES};
use crate::lenient_json::LenientJson;
use crate::merge::Prefer;
use crate::persist;
use crate::AppState;

const GIT_TIMEOUT: Duration = Duration::from_secs(120);

fn api_err(status: StatusCode, code: &'static str, msg: impl Into<String>) -> AppError {
    AppError::Api(status, code, msg.into())
}

// ------------------------------------------------------------------ URLs

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UrlKind {
    Ssh,
    Https,
}

/// The host of a git URL, and whether it is SSH or HTTPS.  Only `ssh://`, `https://` and scp-like `user@host:path`
/// are accepted: never a local path, `file://`, `ext::` or plain `http://`, and never a host on this machine's
/// network (localhost, private and link-local addresses), so a URL cannot reach the server's own neighbours.
pub fn check_url(url: &str) -> Result<(UrlKind, String), String> {
    let u = url.trim();
    if u.is_empty() || u.len() > 500 || u.starts_with('-') || u.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("give the repository's clone URL (ssh://..., git@host:path or https://...)".into());
    }
    let (kind, rest) = if let Some(r) = u.strip_prefix("ssh://") {
        (UrlKind::Ssh, r)
    } else if let Some(r) = u.strip_prefix("https://") {
        (UrlKind::Https, r)
    } else if u.contains("://") || u.contains("::") {
        return Err("only ssh:// and https:// URLs (or git@host:path) are supported".into());
    } else {
        // scp-like: [user@]host:path, where the colon comes before any slash
        let colon = u.find(':').ok_or("give the repository's clone URL (ssh://..., git@host:path or https://...)")?;
        if u[..colon].contains('/') {
            return Err("a local path is not a repository URL".into());
        }
        let host = &u[..colon];
        if u[colon + 1..].is_empty() {
            return Err("the URL has no repository path".into());
        }
        (UrlKind::Ssh, host)
    };
    let authority = rest.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = if let Some(h) = host_port.strip_prefix('[') { h.split(']').next().unwrap_or("") } else { host_port.split(':').next().unwrap_or("") };
    let host = host.to_ascii_lowercase();
    if host.is_empty() || host.starts_with('-') {
        return Err("the URL has no host".into());
    }
    if private_host(&host) {
        return Err(format!("{host} is not a public host"));
    }
    if kind == UrlKind::Https && rest.split('/').next().unwrap_or("").contains('@') {
        return Err("leave the user name and token out of the URL: give them as the HTTPS user name and token".into());
    }
    Ok((kind, host))
}

fn private_host(host: &str) -> bool {
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".internal") || host.ends_with(".local") || !host.contains(['.', ':']) {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v) => v.is_loopback() || v.is_private() || v.is_link_local() || v.is_unspecified() || v.is_broadcast() || v.octets()[0] == 100 && (64..128).contains(&v.octets()[1]),
            std::net::IpAddr::V6(v) => v.is_loopback() || v.is_unspecified() || (v.segments()[0] & 0xfe00) == 0xfc00 || (v.segments()[0] & 0xffc0) == 0xfe80,
        };
    }
    false
}

fn clean_branch(b: &str) -> AppResult<String> {
    let b = b.trim();
    let b = if b.is_empty() { "main" } else { b };
    if b.len() > 200 || b.starts_with('-') || b.starts_with('/') || b.ends_with('/') || b.ends_with(".lock") || b.contains("..")
        || b.contains("@{") || b.chars().any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c))
    {
        return Err(AppError::BadRequest("that is not a branch name git allows".into()));
    }
    Ok(b.to_string())
}

fn clean_subdir(s: &str) -> AppResult<String> {
    let s = s.trim().trim_matches('/');
    if s.split('/').any(|p| p == ".." || p == "." || p.is_empty() && !s.is_empty()) || s.starts_with('-') || s.chars().any(|c| c.is_control()) {
        return Err(AppError::BadRequest("the folder is a path inside the repository, like hardware/main-board".into()));
    }
    Ok(s.to_string())
}

// ------------------------------------------------------------------ the link

#[derive(Debug, Clone)]
struct Link {
    url: String,
    branch: String,
    subdir: String,
    auth: String,
    ssh_private: Option<String>,
    ssh_public: Option<String>,
    known_hosts: Option<String>,
    https_user: Option<String>,
    https_token: Option<String>,
    linked_by: Option<String>,
    base_commit: Option<String>,
    synced_at: Option<chrono::DateTime<chrono::Utc>>,
}

async fn load_link(state: &AppState, id: Uuid) -> AppResult<Option<Link>> {
    let row = sqlx::query(
        "SELECT r.url, r.branch, r.subdir, r.auth, r.ssh_private, r.ssh_public, r.known_hosts, r.https_user, r.https_token,
                r.base_commit, r.synced_at, u.login
         FROM project_git_remotes r LEFT JOIN users u ON u.id = r.linked_by WHERE r.project_id = $1",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?;
    Ok(row.map(|r| Link {
        url: r.get("url"),
        branch: r.get("branch"),
        subdir: r.get("subdir"),
        auth: r.get("auth"),
        ssh_private: r.get::<Option<Vec<u8>>, _>("ssh_private").and_then(|b| unseal_str(state, &b)),
        ssh_public: r.get("ssh_public"),
        known_hosts: r.get("known_hosts"),
        https_user: r.get("https_user"),
        https_token: r.get::<Option<Vec<u8>>, _>("https_token").and_then(|b| unseal_str(state, &b)),
        linked_by: r.get("login"),
        base_commit: r.get("base_commit"),
        synced_at: r.get("synced_at"),
    }))
}

fn link_json(l: &Link) -> Value {
    json!({
        "linked": true, "url": l.url, "branch": l.branch, "subdir": l.subdir, "auth": l.auth,
        "publicKey": l.ssh_public, "httpsUser": l.https_user, "hasToken": l.https_token.is_some(),
        "hostKeyPinned": l.known_hosts.as_deref().is_some_and(|k| !k.trim().is_empty()),
        "linkedBy": l.linked_by, "baseCommit": l.base_commit, "syncedAt": l.synced_at.map(|t| t.to_rfc3339()),
    })
}

// ------------------------------------------------------------------ running git

/// A scratch folder for one git call's key, known hosts and index; removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> std::io::Result<Self> {
        let p = std::env::temp_dir().join(format!("junction-git-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&p)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(Self(p))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// git with one project's credentials, against its cached mirror of the remote.
struct Git {
    repo: PathBuf,
    env: Vec<(String, String)>,
    scratch: Scratch,
    url: String,
}

fn shell_quote(p: &FsPath) -> String {
    format!("'{}'", p.display().to_string().replace('\'', "'\\''"))
}

fn write_private(path: &FsPath, text: &str) -> std::io::Result<()> {
    std::fs::write(path, text)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

/// The cached bare repository of a project's remote (fetched into, never checked out).
fn cache_dir(project: Uuid) -> PathBuf {
    std::env::temp_dir().join("junction-git-remotes").join(format!("{project}.git"))
}

impl Git {
    fn new(project: Uuid, link: &Link) -> AppResult<Self> {
        let scratch = Scratch::new().map_err(|e| anyhow::anyhow!("git scratch: {e}"))?;
        let mut cfg: Vec<(&str, String)> = vec![
            ("protocol.allow", "never".into()), ("protocol.ssh.allow", "always".into()), ("protocol.https.allow", "always".into()),
            ("credential.helper", String::new()), ("core.hooksPath", "/dev/null".into()), ("http.followRedirects", "false".into()),
            ("init.defaultBranch", "main".into()),
        ];
        let mut env: Vec<(String, String)> = vec![
            ("GIT_TERMINAL_PROMPT".into(), "0".into()), ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
            ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()), ("HOME".into(), scratch.0.display().to_string()),
            ("GIT_ASKPASS".into(), "/bin/false".into()), ("SSH_ASKPASS".into(), "/bin/false".into()),
        ];
        let (kind, _) = check_url(&link.url).map_err(AppError::BadRequest)?;
        if kind == UrlKind::Ssh {
            let kh = scratch.0.join("known_hosts");
            write_private(&kh, link.known_hosts.as_deref().unwrap_or("")).map_err(|e| anyhow::anyhow!("known hosts: {e}"))?;
            let pinned = link.known_hosts.as_deref().is_some_and(|k| !k.trim().is_empty());
            let mut ssh = format!(
                "ssh -o BatchMode=yes -o ConnectTimeout=20 -o UserKnownHostsFile={} -o StrictHostKeyChecking={} -o IdentitiesOnly=yes",
                shell_quote(&kh), if pinned { "yes" } else { "accept-new" }
            );
            if let (Some(key), "ssh") = (&link.ssh_private, link.auth.as_str()) {
                let kp = scratch.0.join("id_ed25519");
                write_private(&kp, key).map_err(|e| anyhow::anyhow!("deploy key: {e}"))?;
                ssh.push_str(&format!(" -i {}", shell_quote(&kp)));
            }
            env.push(("GIT_SSH_COMMAND".into(), ssh));
        } else if let (Some(token), "https") = (&link.https_token, link.auth.as_str()) {
            use base64::Engine;
            let user = link.https_user.as_deref().filter(|u| !u.is_empty()).unwrap_or("oauth2");
            let basic = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{token}"));
            cfg.push(("http.extraHeader", format!("Authorization: Basic {basic}")));
        }
        env.push(("GIT_CONFIG_COUNT".into(), cfg.len().to_string()));
        for (i, (k, v)) in cfg.into_iter().enumerate() {
            env.push((format!("GIT_CONFIG_KEY_{i}"), k.into()));
            env.push((format!("GIT_CONFIG_VALUE_{i}"), v));
        }
        Ok(Self { repo: cache_dir(project), env, scratch, url: link.url.clone() })
    }

    /// Runs git in the cached repository; stdout, or the failure in words a person can act on.
    async fn run(&self, args: &[&str], input: Option<&[u8]>, extra_env: &[(&str, String)]) -> AppResult<Vec<u8>> {
        let mut cmd = tokio::process::Command::new("git");
        cmd.arg("--git-dir").arg(&self.repo).args(args).env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()))
            .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        for (k, v) in &self.env {
            cmd.env(k, v);
        }
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                api_err(StatusCode::SERVICE_UNAVAILABLE, "git_missing", "This server has no git installed.")
            } else {
                AppError::from(anyhow::anyhow!("git: {e}"))
            }
        })?;
        if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
            stdin.write_all(data).await.map_err(|e| anyhow::anyhow!("git stdin: {e}"))?;
        }
        let out = tokio::time::timeout(GIT_TIMEOUT, child.wait_with_output()).await
            .map_err(|_| api_err(StatusCode::GATEWAY_TIMEOUT, "git_timeout", "The git host took too long to answer."))?
            .map_err(|e| anyhow::anyhow!("git: {e}"))?;
        if !out.status.success() {
            return Err(git_failure(&String::from_utf8_lossy(&out.stderr)));
        }
        Ok(out.stdout)
    }

    async fn text(&self, args: &[&str]) -> AppResult<String> {
        Ok(String::from_utf8_lossy(&self.run(args, None, &[]).await?).trim().to_string())
    }

    /// The host keys this call saw (pinned after the first connection).
    fn known_hosts(&self) -> Option<String> {
        std::fs::read_to_string(self.scratch.0.join("known_hosts")).ok().filter(|k| !k.trim().is_empty())
    }

    async fn ensure_repo(&self) -> AppResult<()> {
        if !self.repo.join("HEAD").exists() {
            std::fs::create_dir_all(&self.repo).map_err(|e| anyhow::anyhow!("git cache: {e}"))?;
            self.run(&["init", "--bare", "-q"], None, &[]).await?;
        }
        Ok(())
    }

    /// Fetches the branch; its head commit, or None when the branch does not exist yet.
    async fn fetch(&self, branch: &str) -> AppResult<Option<String>> {
        self.ensure_repo().await?;
        let refname = format!("refs/heads/{branch}");
        let listed = self.text(&["ls-remote", "--", &self.url, &refname]).await?;
        let Some(head) = listed.lines().find(|l| l.ends_with(&format!("\t{refname}"))).and_then(|l| l.split('\t').next()) else {
            return Ok(None);
        };
        let head = head.to_string();
        let have = self.run(&["cat-file", "-e", &format!("{head}^{{commit}}")], None, &[]).await.is_ok();
        if !have {
            self.run(&["fetch", "--no-tags", "-q", "--", &self.url, &format!("+{refname}:refs/remotes/r/{branch}")], None, &[]).await?;
        }
        Ok(Some(head))
    }

    /// Every file under the folder at a commit: path (inside the folder) -> (blob id, size).
    async fn tree(&self, commit: &str, subdir: &str) -> AppResult<HashMap<String, (String, u64)>> {
        let mut args = vec!["ls-tree", "-r", "-l", "-z", "--full-tree", commit];
        if !subdir.is_empty() {
            args.push("--");
            args.push(subdir);
        }
        let out = self.run(&args, None, &[]).await?;
        let prefix = if subdir.is_empty() { String::new() } else { format!("{subdir}/") };
        let mut files = HashMap::new();
        for rec in out.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let rec = String::from_utf8_lossy(rec);
            let Some((meta, path)) = rec.split_once('\t') else { continue };
            let f: Vec<&str> = meta.split_whitespace().collect();
            if f.len() < 4 || f[1] != "blob" || f[0] == "120000" {
                continue;
            }
            let Some(rel) = path.strip_prefix(&prefix) else { continue };
            files.insert(rel.to_string(), (f[2].to_string(), f[3].parse().unwrap_or(0)));
        }
        Ok(files)
    }

    /// A commit on top of `head` (or a first commit) that writes or (None) deletes the given files under the folder;
    /// the commit and each file's new blob id.  Built in a scratch index: the cached repository has no checkout.
    async fn commit_files(&self, head: Option<&str>, subdir: &str, changes: &[(String, Option<Vec<u8>>)], message: &str, name: &str, email: &str)
        -> AppResult<(String, Vec<(String, Option<String>)>)> {
        let wt = self.scratch.0.join("wt");
        std::fs::create_dir_all(&wt).map_err(|e| anyhow::anyhow!("git scratch: {e}"))?;
        let env = [("GIT_INDEX_FILE", self.scratch.0.join("index").display().to_string()), ("GIT_WORK_TREE", wt.display().to_string())];
        match head {
            Some(h) => self.run(&["read-tree", h], None, &env).await?,
            None => self.run(&["read-tree", "--empty"], None, &env).await?,
        };
        let full = |path: &str| if subdir.is_empty() { path.to_string() } else { format!("{subdir}/{path}") };
        let mut shas = Vec::new();
        for (path, content) in changes {
            match content {
                None => {
                    self.run(&["update-index", "--force-remove", "--", &full(path)], None, &env).await?;
                    shas.push((path.clone(), None));
                }
                Some(bytes) => {
                    let sha = String::from_utf8_lossy(&self.run(&["hash-object", "-w", "--stdin"], Some(bytes), &[]).await?).trim().to_string();
                    self.run(&["update-index", "--add", "--cacheinfo", &format!("100644,{sha},{}", full(path))], None, &env).await?;
                    shas.push((path.clone(), Some(sha)));
                }
            }
        }
        let tree = String::from_utf8_lossy(&self.run(&["write-tree"], None, &env).await?).trim().to_string();
        let who = [("GIT_AUTHOR_NAME", name.to_string()), ("GIT_AUTHOR_EMAIL", email.to_string()), ("GIT_COMMITTER_NAME", name.to_string()), ("GIT_COMMITTER_EMAIL", email.to_string())];
        let mut args = vec!["commit-tree", tree.as_str(), "-m", message];
        if let Some(h) = head {
            args.push("-p");
            args.push(h);
        }
        let commit = String::from_utf8_lossy(&self.run(&args, None, &who).await?).trim().to_string();
        Ok((commit, shas))
    }

    /// Pushes a commit to the branch, never forced: a branch that moved since the fetch rejects it.
    async fn push_commit(&self, commit: &str, branch: &str) -> AppResult<()> {
        self.run(&["push", "-q", "--", &self.url, &format!("{commit}:refs/heads/{branch}")], None, &[]).await?;
        let _ = self.run(&["update-ref", &format!("refs/remotes/r/{branch}"), commit], None, &[]).await;
        Ok(())
    }

    async fn blob(&self, sha: &str) -> AppResult<Vec<u8>> {
        self.run(&["cat-file", "blob", sha], None, &[]).await
    }
}

/// git's complaint, put as what to do about it.
fn git_failure(stderr: &str) -> AppError {
    let s = stderr.to_lowercase();
    let msg = |code, text: &str| api_err(StatusCode::BAD_GATEWAY, code, text.to_string());
    if s.contains("permission denied (publickey") || s.contains("could not read from remote repository") && s.contains("publickey") {
        return msg("git_key_refused", "The host refused the deploy key. Add the project's public key to the repository (as a deploy key with write access to push), then try again.");
    }
    if s.contains("host key verification failed") || s.contains("remote host identification has changed") {
        return msg("git_host_key", "The host's SSH key is not the one this project pinned when it first connected. If the host really changed its key, link the repository again.");
    }
    if s.contains("authentication failed") || s.contains("could not read username") || s.contains("http basic: access denied") || s.contains("403") && s.contains("http") {
        return msg("git_auth", "The host refused the user name and token. Check that the token can read (and, to push, write) the repository.");
    }
    if s.contains("could not resolve host") || s.contains("connection timed out") || s.contains("connection refused") || s.contains("network is unreachable") {
        return msg("git_unreachable", "The git host could not be reached.");
    }
    if s.contains("repository not found") || s.contains("does not appear to be a git repository") || s.contains("not found") && s.contains("repository") {
        return msg("git_not_found", "The host has no such repository, or the key or token cannot see it.");
    }
    if s.contains("non-fast-forward") || s.contains("[rejected]") || s.contains("fetch first") || s.contains("stale info") {
        return api_err(StatusCode::CONFLICT, "git_moved", "The branch moved on the host since the last sync. Pull first, then push.");
    }
    let first = stderr.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with("hint:")).unwrap_or("git failed");
    msg("git_error", &format!("git: {}", first.trim_start_matches("fatal: ").trim_start_matches("error: ")))
}

async fn save_known_hosts(state: &AppState, id: Uuid, link: &Link, git: &Git) -> AppResult<()> {
    if let Some(kh) = git.known_hosts() {
        if link.known_hosts.as_deref() != Some(kh.as_str()) {
            sqlx::query("UPDATE project_git_remotes SET known_hosts = $2 WHERE project_id = $1").bind(id).bind(kh).execute(&state.pool).await?;
        }
    }
    Ok(())
}

async fn load_base(state: &AppState, id: Uuid) -> AppResult<HashMap<String, String>> {
    let rows = sqlx::query("SELECT path, blob_sha FROM project_git_remote_files WHERE project_id = $1").bind(id).fetch_all(&state.pool).await?;
    Ok(rows.into_iter().map(|r| (r.get("path"), r.get("blob_sha"))).collect())
}

/// Records what both sides agree on now (None removes the file from the record) and the commit they agree at.
async fn save_base(state: &AppState, id: Uuid, agreed: &[(String, Option<String>)], commit: Option<&str>) -> AppResult<()> {
    let mut tx = state.pool.begin().await?;
    for (path, sha) in agreed {
        match sha {
            Some(sha) => sqlx::query("INSERT INTO project_git_remote_files (project_id, path, blob_sha) VALUES ($1, $2, $3)
                                      ON CONFLICT (project_id, path) DO UPDATE SET blob_sha = EXCLUDED.blob_sha")
                .bind(id).bind(path).bind(sha).execute(&mut *tx).await?,
            None => sqlx::query("DELETE FROM project_git_remote_files WHERE project_id = $1 AND path = $2").bind(id).bind(path).execute(&mut *tx).await?,
        };
    }
    sqlx::query("UPDATE project_git_remotes SET base_commit = COALESCE($2, base_commit), synced_at = now() WHERE project_id = $1")
        .bind(id).bind(commit).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

// ------------------------------------------------------------------ comparing

struct FileState {
    path: String,
    change: Change,
    op: Op,
    detail: &'static str,
    local: Option<String>,
    remote: Option<(String, u64)>,
}

fn host_words(detail: &'static str) -> String {
    detail.replace("GitHub", "the host")
}

fn compare(local: &std::collections::BTreeMap<String, crate::github::LocalFile>, remote: &HashMap<String, (String, u64)>, base: &HashMap<String, String>) -> Vec<FileState> {
    let paths: BTreeSet<&String> = local.keys().chain(remote.keys()).collect();
    paths.into_iter().filter_map(|p| {
        let l = local.get(p).map(|f| f.sha.clone());
        let r = remote.get(p).cloned();
        let (change, op, detail) = classify(l.as_deref(), r.as_ref().map(|(s, _)| s.as_str()), base.get(p).map(String::as_str))?;
        Some(FileState { path: p.clone(), change, op, detail, local: l, remote: r })
    }).collect()
}

struct Prepared {
    link: Link,
    git: Git,
    head: Option<String>,
    local: std::collections::BTreeMap<String, crate::github::LocalFile>,
    base: HashMap<String, String>,
    files: Vec<FileState>,
}

async fn prepare(state: &AppState, id: Uuid) -> AppResult<Prepared> {
    let link = load_link(state, id).await?.ok_or_else(|| AppError::BadRequest("This project is not linked to a git repository.".into()))?;
    let git = Git::new(id, &link)?;
    let head = git.fetch(&link.branch).await;
    save_known_hosts(state, id, &link, &git).await?;
    let head = head?;
    let remote = match &head { Some(h) => git.tree(h, &link.subdir).await?, None => HashMap::new() };
    freshen(state, id).await?;
    let local = local_files(state, id).await?;
    let base = load_base(state, id).await?;
    let files = compare(&local, &remote, &base);
    Ok(Prepared { link, git, head, local, base, files })
}

fn files_json(files: &[FileState]) -> Value {
    json!(files.iter().filter(|f| f.change != Change::Synced).map(|f| json!({
        "path": f.path, "change": match f.change { Change::Pull => "pull", c => c.as_str() },
        "deleted": f.op == Op::Delete, "detail": host_words(f.detail),
    })).collect::<Vec<_>>())
}

// ------------------------------------------------------------------ handlers

/// `GET /api/projects/{id}/git-remote`
pub async fn get_link(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    access(&state, &user, id).await?;
    Ok(Json(match load_link(&state, id).await? { Some(l) => link_json(&l), None => json!({ "linked": false }) }))
}

#[derive(Deserialize)]
pub struct LinkRequest {
    pub url: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub subdir: String,
    #[serde(default)]
    pub auth: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
    /// Make a new deploy key even though the project has one.
    #[serde(default)]
    pub new_key: bool,
}

async fn make_key(id: Uuid) -> AppResult<(String, String)> {
    let dir = Scratch::new().map_err(|e| anyhow::anyhow!("key scratch: {e}"))?;
    let path = dir.0.join("key");
    let out = tokio::process::Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", &format!("junction-project-{}", &id.to_string()[..8]), "-f"]).arg(&path)
        .stdin(Stdio::null()).output().await
        .map_err(|_| api_err(StatusCode::SERVICE_UNAVAILABLE, "ssh_missing", "This server has no ssh-keygen to make a deploy key."))?;
    if !out.status.success() {
        return Err(anyhow::anyhow!("ssh-keygen: {}", String::from_utf8_lossy(&out.stderr)).into());
    }
    let private = std::fs::read_to_string(&path).map_err(|e| anyhow::anyhow!("key: {e}"))?;
    let public = std::fs::read_to_string(path.with_extension("pub")).map_err(|e| anyhow::anyhow!("key: {e}"))?;
    Ok((private, public.trim().to_string()))
}

/// `PUT /api/projects/{id}/git-remote`
pub async fn put_link(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, LenientJson(req): LenientJson<LinkRequest>) -> AppResult<Json<Value>> {
    let a = access(&state, &user, id).await?;
    require_editor(&a)?;
    let (kind, _) = check_url(&req.url).map_err(AppError::BadRequest)?;
    let branch = clean_branch(&req.branch)?;
    let subdir = clean_subdir(&req.subdir)?;
    let auth = match (req.auth.as_deref(), kind) {
        (Some("none"), _) => "none",
        (Some("https") | None, UrlKind::Https) => if req.token.as_deref().is_some_and(|t| !t.is_empty()) { "https" } else { "none" },
        (Some("ssh") | None, UrlKind::Ssh) => "ssh",
        (Some("https"), UrlKind::Ssh) => return Err(AppError::BadRequest("an SSH URL signs in with the deploy key: choose SSH, or give the https:// URL".into())),
        (Some("ssh"), UrlKind::Https) => return Err(AppError::BadRequest("a deploy key needs the SSH URL (git@host:path or ssh://...)".into())),
        _ => return Err(AppError::BadRequest("auth is ssh, https or none".into())),
    };
    let old = load_link(&state, id).await?;
    let (private, public) = if auth == "ssh" {
        match old.as_ref().and_then(|o| o.ssh_private.clone().zip(o.ssh_public.clone())) {
            Some(k) if !req.new_key => (Some(k.0), Some(k.1)),
            _ => { let (p, q) = make_key(id).await?; (Some(p), Some(q)) }
        }
    } else {
        (None, None)
    };
    let token = match (auth, req.token.as_deref().filter(|t| !t.is_empty())) {
        ("https", Some(t)) => Some(t.to_string()),
        ("https", None) => old.as_ref().and_then(|o| o.https_token.clone()),
        _ => None,
    };
    let same_place = old.as_ref().is_some_and(|o| o.url == req.url.trim() && o.branch == branch && o.subdir == subdir);
    let same_host = old.as_ref().is_some_and(|o| check_url(&o.url).ok().map(|x| x.1) == check_url(&req.url).ok().map(|x| x.1));
    let mut tx = state.pool.begin().await?;
    if !same_place {
        sqlx::query("DELETE FROM project_git_remote_files WHERE project_id = $1").bind(id).execute(&mut *tx).await?;
    }
    sqlx::query(
        "INSERT INTO project_git_remotes (project_id, url, branch, subdir, auth, ssh_private, ssh_public, known_hosts, https_user, https_token, linked_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (project_id) DO UPDATE SET url = EXCLUDED.url, branch = EXCLUDED.branch, subdir = EXCLUDED.subdir, auth = EXCLUDED.auth,
             ssh_private = EXCLUDED.ssh_private, ssh_public = EXCLUDED.ssh_public, known_hosts = EXCLUDED.known_hosts,
             https_user = EXCLUDED.https_user, https_token = EXCLUDED.https_token, linked_by = EXCLUDED.linked_by,
             base_commit = CASE WHEN $12 THEN project_git_remotes.base_commit END,
             synced_at = CASE WHEN $12 THEN project_git_remotes.synced_at END",
    )
    .bind(id).bind(req.url.trim()).bind(&branch).bind(&subdir).bind(auth)
    .bind(private.as_deref().map(|p| seal(&state, p.as_bytes())).transpose()?)
    .bind(&public)
    .bind(if same_host { old.as_ref().and_then(|o| o.known_hosts.clone()) } else { None })
    .bind(req.username.as_deref().map(str::trim).filter(|u| !u.is_empty()))
    .bind(token.as_deref().map(|t| seal(&state, t.as_bytes())).transpose()?)
    .bind(user.id)
    .bind(same_place)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if !same_place {
        let _ = std::fs::remove_dir_all(cache_dir(id));
    }
    let link = load_link(&state, id).await?.ok_or(AppError::NotFound)?;
    Ok(Json(link_json(&link)))
}

/// `DELETE /api/projects/{id}/git-remote`
pub async fn delete_link(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let a = access(&state, &user, id).await?;
    require_editor(&a)?;
    sqlx::query("DELETE FROM project_git_remote_files WHERE project_id = $1").bind(id).execute(&state.pool).await?;
    sqlx::query("DELETE FROM project_git_remotes WHERE project_id = $1").bind(id).execute(&state.pool).await?;
    let _ = std::fs::remove_dir_all(cache_dir(id));
    Ok(Json(json!({ "ok": true, "linked": false })))
}

/// `POST /api/projects/{id}/git-remote/status`
pub async fn status(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    access(&state, &user, id).await?;
    let p = prepare(&state, id).await?;
    let count = |c: Change| p.files.iter().filter(|f| f.change == c).count();
    let mut v = link_json(&p.link);
    v["head"] = json!(p.head);
    v["files"] = files_json(&p.files);
    v["counts"] = json!({ "push": count(Change::Push), "pull": count(Change::Pull), "conflict": count(Change::Conflict), "synced": count(Change::Synced) });
    if let Some(kh) = p.git.known_hosts() {
        v["hostKeyPinned"] = json!(!kh.trim().is_empty());
    }
    Ok(Json(v))
}

#[derive(Deserialize, Default)]
pub struct PushRequest {
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub paths: Option<Vec<String>>,
}

/// `POST /api/projects/{id}/git-remote/push`
pub async fn push(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, LenientJson(req): LenientJson<PushRequest>) -> AppResult<Json<Value>> {
    let a = access(&state, &user, id).await?;
    require_editor(&a)?;
    let p = prepare(&state, id).await?;
    if p.link.auth == "none" {
        return Err(AppError::BadRequest("This repository is linked without a key or token, so it can only be pulled from. Link it with SSH or a token to push.".into()));
    }
    let only: Option<HashSet<&str>> = req.paths.as_ref().map(|v| v.iter().map(String::as_str).collect());
    let picked: Vec<&FileState> = p.files.iter().filter(|f| f.change == Change::Push && only.as_ref().is_none_or(|o| o.contains(f.path.as_str()))).collect();
    let conflicts = p.files.iter().filter(|f| f.change == Change::Conflict && only.as_ref().is_none_or(|o| o.contains(f.path.as_str()))).count();
    if picked.is_empty() {
        return Ok(Json(json!({ "ok": true, "pushed": [], "commit": p.head, "conflicts": conflicts,
            "note": if conflicts > 0 { "Files changed on both sides wait for a pull." } else { "Nothing changed online since the last sync." } })));
    }
    let mut changes: Vec<(String, Option<Vec<u8>>)> = Vec::new();
    let mut pushed = Vec::new();
    for f in &picked {
        if f.op == Op::Delete {
            changes.push((f.path.clone(), None));
            pushed.push(json!({ "path": f.path, "action": "deleted" }));
            continue;
        }
        let lf = p.local.get(&f.path).ok_or(AppError::NotFound)?;
        let (_, content) = snapshot_file(&state, &lf.doc).await?.ok_or(AppError::NotFound)?;
        changes.push((f.path.clone(), Some(content)));
        pushed.push(json!({ "path": f.path, "action": if f.remote.is_some() { "updated" } else { "added" } }));
    }
    let message = req.message.as_deref().map(str::trim).filter(|m| !m.is_empty()).map(str::to_string)
        .unwrap_or_else(|| format!("Update {} from Junction", a.project.name));
    let name = user.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| user.login.clone());
    let email = format!("{}+{}@users.noreply.github.com", user.github_id, user.login);
    let (commit, mut agreed) = p.git.commit_files(p.head.as_deref(), &p.link.subdir, &changes, &message, &name, &email).await?;
    // Never forced: a branch that moved since the fetch rejects the push.
    p.git.push_commit(&commit, &p.link.branch).await?;
    // What both sides now agree on: the files pushed and the ones that already matched.
    agreed.extend(p.files.iter().filter(|f| f.change == Change::Synced).filter_map(|f| f.local.clone().map(|s| (f.path.clone(), Some(s)))));
    // A file only the host changed keeps its old ancestor (it still waits for a pull): the new commit doesn't touch it.
    save_base(&state, id, &agreed, Some(&commit)).await?;
    Ok(Json(json!({ "ok": true, "pushed": pushed, "commit": commit, "conflicts": conflicts })))
}

#[derive(Deserialize, Default)]
pub struct PullRequest {
    #[serde(default)]
    pub paths: Option<Vec<String>>,
    /// For a file changed on both sides: "online" keeps ours, "remote" takes the host's, "merge" merges.
    #[serde(default)]
    pub resolve: HashMap<String, String>,
    /// Pull over a file whose live edits no desktop has saved yet.
    #[serde(default)]
    pub force: bool,
}

/// `POST /api/projects/{id}/git-remote/pull`
pub async fn pull(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, LenientJson(req): LenientJson<PullRequest>) -> AppResult<Json<Value>> {
    let a = access(&state, &user, id).await?;
    require_editor(&a)?;
    let p = prepare(&state, id).await?;
    let head = p.head.clone().ok_or_else(|| AppError::BadRequest(format!("The repository has no branch named {} yet. Push first.", p.link.branch)))?;
    let only: Option<HashSet<&str>> = req.paths.as_ref().map(|v| v.iter().map(String::as_str).collect());
    if p.local.len() + p.files.iter().filter(|f| f.local.is_none() && f.remote.is_some()).count() > MAX_FILES {
        return Err(AppError::BadRequest(format!("Pulling would exceed {MAX_FILES} files in the project.")));
    }
    let base_tree = match &p.link.base_commit { Some(b) => p.git.tree(b, &p.link.subdir).await.ok(), None => None };
    let stamp = format!("Before git pull {}", chrono::Utc::now().format("%Y-%m-%d %H:%M"));
    let (mut updated, mut skipped, mut agreed) = (Vec::new(), Vec::new(), Vec::<(String, Option<String>)>::new());
    for f in &p.files {
        if !matches!(f.change, Change::Pull | Change::Conflict) || only.as_ref().is_some_and(|o| !o.contains(f.path.as_str())) {
            continue;
        }
        let mut skip = |why: &str| skipped.push(json!({ "path": f.path, "reason": why }));
        let lf = p.local.get(&f.path);
        let wanted = req.resolve.get(&f.path).map(String::as_str);
        if lf.is_some_and(|lf| lf.unsaved_ops > 0) && !req.force && wanted != Some("online") {
            skip("has live edits that are not saved yet; save in the desktop app, or pull anyway");
            continue;
        }
        if f.op == Op::Delete {
            match (&f.remote, lf) {
                (None, Some(lf)) => match if f.change == Change::Pull { Some("remote") } else { wanted } {
                    Some("remote") => {
                        keep_removed(&state, id, user.id, &lf.doc).await?;
                        persist::delete_document(&state.pool, lf.doc.id).await?;
                        agreed.push((f.path.clone(), None));
                        updated.push(json!({ "path": f.path, "action": "removed" }));
                    }
                    Some("online") => { agreed.push((f.path.clone(), None)); updated.push(json!({ "path": f.path, "action": "kept online" })); }
                    _ => skip("deleted on the host but changed online; choose to keep it or remove it"),
                },
                (Some((sha, size)), None) => match wanted {
                    Some("remote") => {
                        if *size > MAX_FILE_BYTES { skip("too large"); continue; }
                        let content = p.git.blob(sha).await?;
                        let doc = persist::create_document(&state.pool, id, &f.path, doc_type_for(&f.path)).await?;
                        persist::insert_snapshot(&state.pool, doc.id, 0, &content, None, Some(user.id)).await?;
                        agreed.push((f.path.clone(), Some(sha.clone())));
                        updated.push(json!({ "path": f.path, "action": "added" }));
                    }
                    Some("online") => { agreed.push((f.path.clone(), Some(sha.clone()))); updated.push(json!({ "path": f.path, "action": "kept deleted" })); }
                    _ => skip("deleted online but changed on the host; choose to bring it back or delete it there"),
                },
                _ => {}
            }
            continue;
        }
        let Some((sha, size)) = &f.remote else { continue };
        if *size > MAX_FILE_BYTES { skip("too large"); continue; }
        let choice = match f.change {
            Change::Pull => "remote",
            _ => match wanted {
                Some(c @ ("merge" | "remote" | "online")) => c,
                _ if crate::dockind::of(doc_type_for(&f.path)).file_mergeable() => "merge",
                _ => { skip("changed on both sides; choose which version to keep"); continue; }
            },
        };
        if choice == "online" {
            agreed.push((f.path.clone(), Some(sha.clone())));
            updated.push(json!({ "path": f.path, "action": "kept online" }));
            continue;
        }
        let theirs = p.git.blob(sha).await?;
        let mut report = json!({ "path": f.path, "action": "updated" });
        let content = if choice == "merge" {
            let Some(lf) = lf else { skip("could not be merged"); continue };
            let (_, ours) = snapshot_file(&state, &lf.doc).await?.ok_or(AppError::NotFound)?;
            let base_sha = p.base.get(&f.path).cloned().or_else(|| base_tree.as_ref().and_then(|t| t.get(&f.path).map(|x| x.0.clone())));
            let base_bytes = match base_sha { Some(b) => p.git.blob(&b).await.ok(), None => None };
            let merged = match (std::str::from_utf8(&ours), std::str::from_utf8(&theirs)) {
                (Ok(o), Ok(t)) => crate::dockind::merge3_text(base_bytes.as_deref().and_then(|b| std::str::from_utf8(b).ok()), o, t, Prefer::Ours),
                _ => None,
            };
            let Some(m) = merged else { skip("could not be merged automatically; choose which version to keep"); continue };
            report = json!({ "path": f.path, "action": "merged", "fromRemote": m.from_theirs, "fromOnline": m.from_ours, "conflicts": m.conflicts });
            m.text.into_bytes()
        } else {
            theirs
        };
        match lf {
            Some(lf) => {
                if blob_sha(&content) != lf.sha {
                    crate::versions::keep_doc(&state.pool, id, user.id, &stamp, &lf.doc).await?;
                    crate::versions::reset_to_content(&state, user.id, lf.doc.id, &content).await?;
                }
            }
            None => {
                let doc = persist::create_document(&state.pool, id, &f.path, doc_type_for(&f.path)).await?;
                persist::insert_snapshot(&state.pool, doc.id, 0, &content, None, Some(user.id)).await?;
                report["action"] = json!("added");
            }
        }
        // The host's version is the new common ancestor (a merge that differs from it shows as changed online).
        agreed.push((f.path.clone(), Some(sha.clone())));
        updated.push(report);
    }
    agreed.extend(p.files.iter().filter(|f| f.change == Change::Synced).filter_map(|f| f.local.clone().map(|s| (f.path.clone(), Some(s)))));
    let all_pulled = skipped.is_empty() && only.is_none();
    save_base(&state, id, &agreed, all_pulled.then_some(head.as_str())).await?;
    Ok(Json(json!({
        "ok": true, "updated": updated, "skipped": skipped, "head": head,
        "checkpoint": if updated.iter().any(|u| matches!(u["action"].as_str(), Some("updated" | "merged"))) { json!(stamp) } else { Value::Null },
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_hosts_and_names() {
        assert_eq!(check_url("git@gitlab.com:team/board.git").unwrap(), (UrlKind::Ssh, "gitlab.com".into()));
        assert_eq!(check_url("ssh://git@git.example.org:2222/hw/board.git").unwrap(), (UrlKind::Ssh, "git.example.org".into()));
        assert_eq!(check_url("https://codeberg.org/me/board.git").unwrap(), (UrlKind::Https, "codeberg.org".into()));
        for bad in ["", "/srv/repo.git", "file:///etc", "ext::sh -c id", "http://example.com/x.git", "-oProxyCommand=x", "git@localhost:x.git",
                    "https://127.0.0.1/x.git", "https://10.0.0.5/x.git", "https://[::1]/x.git", "ssh://git@169.254.169.254/x", "https://tok@gitlab.com/x.git",
                    "git@intranet:x.git", "./rel:path", "https://gitlab.com /x"] {
            assert!(check_url(bad).is_err(), "{bad} should be refused");
        }
        assert_eq!(clean_branch("").unwrap(), "main");
        assert!(clean_branch("feature/board-v2").is_ok());
        for bad in ["-x", "a..b", "a b", "x.lock", "a:b", "@{1}"] {
            assert!(clean_branch(bad).is_err(), "{bad}");
        }
        assert_eq!(clean_subdir("/hardware/main/").unwrap(), "hardware/main");
        assert!(clean_subdir("../x").is_err() && clean_subdir("a//b").is_err());
    }

    #[test]
    fn git_complaints_in_words() {
        let code = |e: AppError| match e { AppError::Api(_, c, _) => c, _ => "" };
        assert_eq!(code(git_failure("git@gitlab.com: Permission denied (publickey).\nfatal: Could not read from remote repository.")), "git_key_refused");
        assert_eq!(code(git_failure("Host key verification failed.")), "git_host_key");
        assert_eq!(code(git_failure(" ! [rejected]        abc -> main (non-fast-forward)")), "git_moved");
        assert_eq!(code(git_failure("fatal: Authentication failed for 'https://x/'")), "git_auth");
        assert_eq!(code(git_failure("fatal: weird thing")), "git_error");
    }

    /// The real thing against a local bare repository (file:// is refused for people, so the test drives git directly).
    #[tokio::test]
    async fn tree_blob_and_fetch_against_a_local_repository() {
        if std::process::Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let dir = Scratch::new().unwrap();
        let origin = dir.0.join("origin.git");
        let sh = |args: &[&str]| assert!(std::process::Command::new("git").args(args).env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
            .output().unwrap().status.success(), "{args:?}");
        let work = dir.0.join("work");
        sh(&["init", "-q", "--bare", origin.to_str().unwrap()]);
        sh(&["init", "-q", "-b", "main", work.to_str().unwrap()]);
        std::fs::create_dir_all(work.join("hw")).unwrap();
        std::fs::write(work.join("hw/board.kicad_pcb"), "(kicad_pcb)\n").unwrap();
        std::fs::write(work.join("README.md"), "x\n").unwrap();
        sh(&["-C", work.to_str().unwrap(), "add", "."]);
        sh(&["-C", work.to_str().unwrap(), "commit", "-q", "-m", "one"]);
        sh(&["-C", work.to_str().unwrap(), "push", "-q", origin.to_str().unwrap(), "main"]);
        let link = Link { url: "https://example.com/x.git".into(), branch: "main".into(), subdir: "hw".into(), auth: "none".into(), ssh_private: None,
            ssh_public: None, known_hosts: None, https_user: None, https_token: None, linked_by: None, base_commit: None, synced_at: None };
        let mut git = Git::new(Uuid::new_v4(), &link).unwrap();
        git.repo = dir.0.join("cache.git");
        git.url = format!("file://{}", origin.display());
        git.env.push(("GIT_CONFIG_COUNT".into(), "0".into()));
        let head = git.fetch("main").await.unwrap().expect("branch exists");
        assert!(git.fetch("nope").await.unwrap().is_none());
        let tree = git.tree(&head, "hw").await.unwrap();
        assert_eq!(tree.len(), 1, "only the folder's files: {tree:?}");
        let (sha, size) = &tree["board.kicad_pcb"];
        assert_eq!(*size, 12);
        assert_eq!(sha, &blob_sha(b"(kicad_pcb)\n"));
        assert_eq!(git.blob(sha).await.unwrap(), b"(kicad_pcb)\n");

        // A push: one file changed, one added, one deleted, only inside the folder.
        let changes = vec![("board.kicad_pcb".to_string(), None), ("board.kicad_sch".to_string(), Some(b"(kicad_sch)\n".to_vec()))];
        let (commit, shas) = git.commit_files(Some(&head), "hw", &changes, "from junction", "Ann", "ann@example.com").await.unwrap();
        assert_eq!(shas[1].1.as_deref(), Some(blob_sha(b"(kicad_sch)\n").as_str()));
        git.push_commit(&commit, "main").await.unwrap();
        let head2 = git.fetch("main").await.unwrap().unwrap();
        assert_eq!(head2, commit);
        let tree = git.tree(&head2, "hw").await.unwrap();
        assert_eq!(tree.keys().collect::<Vec<_>>(), vec!["board.kicad_sch"]);
        assert!(git.tree(&head2, "").await.unwrap().contains_key("README.md"), "files outside the folder are kept");
        assert_eq!(git.text(&["log", "-1", "--format=%an <%ae> %s", &head2]).await.unwrap(), "Ann <ann@example.com> from junction");
        // A push from an old head is refused, never forced.
        let (stale, _) = git.commit_files(Some(&head), "hw", &[], "stale", "Ann", "ann@example.com").await.unwrap();
        let e = git.push_commit(&stale, "main").await.unwrap_err();
        assert!(matches!(e, AppError::Api(StatusCode::CONFLICT, "git_moved", _)), "{e:?}");
    }
}
