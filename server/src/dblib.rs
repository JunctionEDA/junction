//! Database libraries served by the server (KiCad's database libraries, Altium's DbLib): a project's `.kicad_dbl`
//! names a company parts database and the tables that hold its parts; the server connects to it and serves the
//! parts to the web symbol and footprint choosers and to MCP, so nobody needs an ODBC driver on their own machine.
//!
//! The config is KiCad's `.kicad_dbl` JSON, unchanged, so desktop KiCad opens the same project with the same
//! library: `source` (type odbc, dsn, username, password, connection_string, timeout_seconds) and `libraries`
//! (name, table, key, symbols, footprints, fields, properties).  The server reads `connection_string` (or the DSN
//! parts) and picks a driver from it:
//!
//! - `postgres://…`, `mysql://…` / `mariadb://…`, `mssql://…` / `sqlserver://…` URLs, or ODBC strings whose Driver
//!   names PostgreSQL, MySQL / MariaDB or SQL Server, connect with the server's own drivers;
//! - `sqlite:parts.sqlite` (or an ODBC SQLite3 driver with Database=) opens a SQLite file stored in the project;
//! - anything else is ODBC and needs a server built with the `odbc` feature and the driver installed.
//!
//! `${secret:NAME}` anywhere in the source is replaced by the project secret (`secrets.rs`), so a password never
//! sits in the project file.  The hosted server connects only to public addresses (KC_DBLIB_ALLOW_PRIVATE=1 lifts
//! that for self-hosting), every query is a parameterised SELECT over the table and columns the config names, and
//! connections are kept for a few minutes per project.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::persist::{self, User};
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{id}/dblibs", get(list_dblibs))
        .route("/api/projects/{id}/dblibs/search", get(search))
        .route("/api/projects/{id}/dblibs/part", get(part))
        .route("/api/projects/{id}/dblibs/test", post(test))
}

fn bad(msg: impl Into<String>) -> AppError {
    AppError::BadRequest(msg.into())
}
fn gateway(msg: impl Into<String>) -> AppError {
    AppError::Api(StatusCode::BAD_GATEWAY, "dblib_error", msg.into())
}

// ---------------------------------------------------------------- the .kicad_dbl config

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Source {
    #[serde(default, rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub dsn: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub connection_string: String,
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
}
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Field {
    #[serde(default)]
    pub column: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub visible_on_add: bool,
    #[serde(default)]
    pub visible_in_chooser: bool,
    #[serde(default)]
    pub show_name: bool,
    #[serde(default)]
    pub inherit_properties: bool,
}
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Properties {
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub footprint_filters: String,
    #[serde(default)]
    pub keywords: String,
    #[serde(default)]
    pub exclude_from_sim: String,
    #[serde(default)]
    pub exclude_from_bom: String,
    #[serde(default)]
    pub exclude_from_board: String,
}
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Library {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub table: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub symbols: String,
    #[serde(default)]
    pub footprints: String,
    #[serde(default)]
    pub fields: Vec<Field>,
    #[serde(default)]
    pub properties: Properties,
}
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Config {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub source: Source,
    #[serde(default)]
    pub libraries: Vec<Library>,
}

pub fn parse_config(text: &str) -> AppResult<Config> {
    let c: Config = serde_json::from_str(text).map_err(|e| bad(format!("The .kicad_dbl is not valid JSON in KiCad's database library format: {e}")))?;
    if c.libraries.is_empty() {
        return Err(bad("The .kicad_dbl lists no libraries (each names a table, its key column and its symbols column)."));
    }
    for l in &c.libraries {
        if l.name.trim().is_empty() || l.table.trim().is_empty() || l.key.trim().is_empty() {
            return Err(bad(format!("Library \"{}\" needs a name, a table and a key column.", l.name)));
        }
        for col in std::iter::once(&l.table).chain([&l.key, &l.symbols, &l.footprints]).chain(l.fields.iter().map(|f| &f.column)) {
            if col.chars().any(char::is_control) || col.len() > 128 {
                return Err(bad(format!("{col:?} is not a table or column name the server will query.")));
            }
        }
    }
    Ok(c)
}

// ---------------------------------------------------------------- connection strings

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Postgres,
    MySql,
    Sqlite,
    MsSql,
    Odbc,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub dialect: Dialect,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub user: String,
    pub password: String,
    /// sqlite: the project file's path; odbc: the whole connection string
    pub raw: String,
    pub params: BTreeMap<String, String>,
}

/// `k=v;k={v;with;semicolons};…` as ODBC writes it, keys lower-cased.
fn odbc_pairs(s: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let mut rest = s.trim();
    while !rest.is_empty() {
        let Some(eq) = rest.find('=') else { break };
        let key = rest[..eq].trim().to_ascii_lowercase();
        let after = rest[eq + 1..].trim_start();
        let (val, next) = if let Some(body) = after.strip_prefix('{') {
            match body.find('}') { Some(e) => (body[..e].to_string(), body[e + 1..].trim_start_matches(|c: char| c == ';' || c.is_whitespace())), None => (body.to_string(), "") }
        } else {
            match after.find(';') { Some(e) => (after[..e].trim().to_string(), &after[e + 1..]), None => (after.trim().to_string(), "") }
        };
        if !key.is_empty() {
            out.insert(key, val);
        }
        rest = next.trim_start();
    }
    out
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Where a source points, from its connection string (a URL or ODBC pairs) and its username / password / DSN.
pub fn target_of(src: &Source) -> AppResult<Target> {
    let cs = src.connection_string.trim();
    let mut t = Target { dialect: Dialect::Odbc, host: String::new(), port: 0, database: String::new(), user: src.username.clone(), password: src.password.clone(), raw: cs.to_string(), params: BTreeMap::new() };
    if cs.is_empty() && src.dsn.trim().is_empty() {
        return Err(bad("The .kicad_dbl source has neither a connection_string nor a dsn."));
    }
    if let Some(path) = cs.strip_prefix("sqlite:") {
        t.dialect = Dialect::Sqlite;
        t.raw = path.trim_start_matches("//").to_string();
        return Ok(t);
    }
    if let Some((scheme, _)) = cs.split_once("://") {
        let url = reqwest::Url::parse(cs).map_err(|_| bad("The connection string is not a URL the server can read."))?;
        t.dialect = match scheme.to_ascii_lowercase().as_str() {
            "postgres" | "postgresql" => Dialect::Postgres,
            "mysql" | "mariadb" => Dialect::MySql,
            "mssql" | "sqlserver" => Dialect::MsSql,
            other => return Err(bad(format!("{other}:// is not a database the server connects to (postgres, mysql, mariadb, mssql, sqlserver, sqlite).")))
        };
        t.host = url.host_str().unwrap_or("").trim_matches(|c| c == '[' || c == ']').to_string();
        t.port = url.port().unwrap_or(match t.dialect { Dialect::Postgres => 5432, Dialect::MySql => 3306, _ => 1433 });
        t.database = url.path().trim_start_matches('/').to_string();
        if !url.username().is_empty() {
            t.user = pct_decode(url.username());
        }
        if let Some(p) = url.password() {
            t.password = pct_decode(p);
        }
        for (k, v) in url.query_pairs() {
            t.params.insert(k.to_ascii_lowercase(), v.into_owned());
        }
        return Ok(t);
    }
    let kv = odbc_pairs(cs);
    let driver = kv.get("driver").map(|d| d.to_ascii_lowercase()).unwrap_or_default();
    let get = |keys: &[&str]| keys.iter().find_map(|k| kv.get(*k).cloned()).unwrap_or_default();
    t.dialect = if driver.contains("postgres") { Dialect::Postgres } else if driver.contains("mysql") || driver.contains("mariadb") { Dialect::MySql }
        else if driver.contains("sql server") || driver.contains("sqlserver") || driver.contains("freetds") { Dialect::MsSql } else if driver.contains("sqlite") { Dialect::Sqlite } else { Dialect::Odbc };
    let server = get(&["server", "servername", "host", "address", "addr"]);
    // SQL Server writes Server=host,port or host\instance
    let (h, p) = match server.split_once(',') { Some((h, p)) => (h.to_string(), p.trim().parse().ok()), None => (server.clone(), None) };
    t.host = h.split('\\').next().unwrap_or("").trim().to_string();
    t.port = p.or_else(|| get(&["port"]).parse().ok()).unwrap_or(match t.dialect { Dialect::Postgres => 5432, Dialect::MySql => 3306, _ => 1433 });
    t.database = get(&["database", "initial catalog", "dbname"]);
    let u = get(&["uid", "user", "user id", "username"]);
    if !u.is_empty() {
        t.user = u;
    }
    let pw = get(&["pwd", "password"]);
    if !pw.is_empty() {
        t.password = pw;
    }
    if t.dialect == Dialect::Sqlite {
        t.raw = t.database.clone();
    }
    if t.dialect == Dialect::Odbc && cs.is_empty() {
        t.raw = format!("DSN={};UID={};PWD={}", src.dsn, src.username, src.password);
    }
    t.params = kv;
    Ok(t)
}

/// Quote a table or column name for the dialect (the config's names, never the person's search text).
pub fn quote(d: Dialect, name: &str) -> String {
    match d {
        Dialect::MySql => format!("`{}`", name.replace('`', "``")),
        Dialect::MsSql => format!("[{}]", name.replace(']', "]]")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}
fn as_text(d: Dialect, col: &str) -> String {
    match d {
        Dialect::MySql => format!("CAST({} AS CHAR)", quote(d, col)),
        Dialect::MsSql => format!("CAST({} AS NVARCHAR(4000))", quote(d, col)),
        _ => format!("CAST({} AS TEXT)", quote(d, col)),
    }
}
fn ph(d: Dialect, i: usize) -> String {
    match d {
        Dialect::Postgres => format!("${i}"),
        Dialect::MsSql => format!("@P{i}"),
        _ => "?".into(),
    }
}

/// The columns a part needs, in order: key, symbols, footprints, the properties, the fields (no repeats, none empty).
fn columns(l: &Library) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let p = &l.properties;
    for c in [&l.key, &l.symbols, &l.footprints, &p.description, &p.keywords, &p.footprint_filters, &p.exclude_from_sim, &p.exclude_from_bom, &p.exclude_from_board].into_iter().chain(l.fields.iter().map(|f| &f.column)) {
        if !c.is_empty() && !out.contains(c) {
            out.push(c.clone());
        }
    }
    out
}

/// The columns a search looks in: the key, description, keywords and the fields the chooser or the placed part shows.
fn shown_columns(l: &Library) -> Vec<&String> {
    [&l.key, &l.properties.description, &l.properties.keywords].into_iter().filter(|c| !c.is_empty())
        .chain(l.fields.iter().filter(|f| f.visible_in_chooser || f.visible_on_add).map(|f| &f.column)).collect()
}
/// The values search_sql binds: numbered placeholders ($1, @P1) take each word once, ? takes one per use.
pub fn search_args(d: Dialect, l: &Library, words: &[String]) -> Vec<String> {
    match d {
        Dialect::Postgres | Dialect::MsSql => words.to_vec(),
        _ => { let n = shown_columns(l).len(); words.iter().flat_map(|w| std::iter::repeat_n(w.clone(), n)).collect() }
    }
}
/// The search: every column the chooser shows matched against the words, case-insensitively, `limit` rows.
pub fn search_sql(d: Dialect, l: &Library, words: usize, limit: usize) -> String {
    let cols = columns(l);
    let shown = shown_columns(l);
    let select = cols.iter().map(|c| format!("{} AS {}", as_text(d, c), quote(d, c))).collect::<Vec<_>>().join(", ");
    let mut conds = Vec::new();
    for w in 0..words {
        let esc = if d == Dialect::MySql { "'\\\\'" } else { "'\\'" };
        let any = shown.iter().map(|c| format!("LOWER({}) LIKE {} ESCAPE {esc}", as_text(d, c), ph(d, w + 1))).collect::<Vec<_>>().join(" OR ");
        conds.push(format!("({any})"));
    }
    let wh = if conds.is_empty() { String::new() } else { format!(" WHERE {}", conds.join(" AND ")) };
    let order = format!(" ORDER BY {}", quote(d, &l.key));
    match d {
        Dialect::MsSql => format!("SELECT TOP {limit} {select} FROM {}{wh}{order}", quote(d, &l.table)),
        _ => format!("SELECT {select} FROM {}{wh}{order} LIMIT {limit}", quote(d, &l.table)),
    }
}
pub fn part_sql(d: Dialect, l: &Library) -> String {
    let select = columns(l).iter().map(|c| format!("{} AS {}", as_text(d, c), quote(d, c))).collect::<Vec<_>>().join(", ");
    let top = if d == Dialect::MsSql { "TOP 1 " } else { "" };
    let lim = if d == Dialect::MsSql { "" } else { " LIMIT 1" };
    format!("SELECT {top}{select} FROM {} WHERE {} = {}{lim}", quote(d, &l.table), as_text(d, &l.key), ph(d, 1))
}

// ---------------------------------------------------------------- connections

type Rows = Vec<BTreeMap<String, Option<String>>>;

enum Conn {
    Any(sqlx::AnyPool),
    MsSql(Arc<tokio::sync::Mutex<tiberius::Client<tokio_util::compat::Compat<tokio::net::TcpStream>>>>),
    #[cfg(feature = "odbc")]
    Odbc(String),
}

struct Cached {
    conn: Arc<Conn>,
    dialect: Dialect,
    at: Instant,
}
fn cache() -> &'static Mutex<HashMap<(Uuid, String), Cached>> {
    static C: OnceLock<Mutex<HashMap<(Uuid, String), Cached>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}
const KEEP: Duration = Duration::from_secs(300);

/// Drop a project's connections (its secrets or config changed).
pub fn forget_project(id: Uuid) {
    if let Ok(mut c) = cache().lock() {
        c.retain(|k, _| k.0 != id);
    }
}

fn allow_private() -> bool {
    matches!(std::env::var("KC_DBLIB_ALLOW_PRIVATE").as_deref(), Ok("1"))
}
async fn vet_host(host: &str, port: u16) -> AppResult<()> {
    if host.is_empty() {
        return Err(bad("The connection string names no server."));
    }
    if allow_private() {
        return Ok(());
    }
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port)).await.map_err(|_| gateway(format!("{host} could not be found.")))?.collect();
    if addrs.is_empty() || !addrs.iter().all(|a| crate::datasheet::public(a.ip())) {
        return Err(bad(format!("{host} is not a public address. The hosted server connects only to databases on the internet; a self-hosted server can reach private ones (KC_DBLIB_ALLOW_PRIVATE=1).")));
    }
    Ok(())
}

/// A SQLite database stored in the project, copied to a temporary file the driver can open read-only.
async fn sqlite_file(state: &AppState, project: Uuid, path: &str) -> AppResult<String> {
    let path = path.trim().trim_start_matches("./");
    if std::path::Path::new(path).is_absolute() || path.contains("..") {
        if matches!(std::env::var("KC_DBLIB_LOCAL_FILES").as_deref(), Ok("1")) && std::path::Path::new(path).is_absolute() {
            return Ok(path.to_string());
        }
        return Err(bad("A SQLite database is a file of the project (sqlite:parts.sqlite)."));
    }
    let docs = persist::project_documents(&state.pool, project).await?;
    let doc = docs.iter().find(|d| d.path == path || d.path.rsplit('/').next() == Some(path)).ok_or_else(|| bad(format!("The project has no file {path}: upload the SQLite database to the project.")))?;
    let (_, bytes) = persist::latest_snapshot(&state.pool, doc.id).await?.ok_or_else(|| bad(format!("{path} is empty.")))?;
    let hash: String = Sha256::digest(&bytes).iter().take(12).map(|b| format!("{b:02x}")).collect();
    let dir = std::env::temp_dir().join("junction-dblib");
    tokio::fs::create_dir_all(&dir).await.map_err(|e| anyhow::anyhow!(e))?;
    let file = dir.join(format!("{project}-{hash}.sqlite"));
    if tokio::fs::metadata(&file).await.is_err() {
        tokio::fs::write(&file, &bytes).await.map_err(|e| anyhow::anyhow!(e))?;
    }
    Ok(file.to_string_lossy().into_owned())
}

async fn connect(state: &AppState, project: Uuid, src: &Source) -> AppResult<(Arc<Conn>, Dialect)> {
    let mut src = src.clone();
    for f in [&mut src.connection_string, &mut src.username, &mut src.password, &mut src.dsn] {
        *f = crate::secrets::expand_secrets(state, project, f).await?;
    }
    let t = target_of(&src)?;
    let key: String = Sha256::digest(format!("{:?}", t).as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    if let Ok(mut c) = cache().lock() {
        c.retain(|_, v| v.at.elapsed() < KEEP);
        if let Some(hit) = c.get(&(project, key.clone())) {
            return Ok((hit.conn.clone(), hit.dialect));
        }
    }
    let timeout = Duration::from_secs(src.timeout_seconds.unwrap_or(5).clamp(1, 30));
    let conn = match t.dialect {
        Dialect::Postgres | Dialect::MySql | Dialect::Sqlite => {
            sqlx::any::install_default_drivers();
            let url = match t.dialect {
                Dialect::Sqlite => format!("sqlite://{}?mode=ro", sqlite_file(state, project, &t.raw).await?),
                d => {
                    vet_host(&t.host, t.port).await?;
                    let scheme = if d == Dialect::Postgres { "postgres" } else { "mysql" };
                    let enc = |s: &str| s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect::<String>();
                    let auth = if t.user.is_empty() { String::new() } else if t.password.is_empty() { format!("{}@", enc(&t.user)) } else { format!("{}:{}@", enc(&t.user), enc(&t.password)) };
                    let mut q: Vec<String> = Vec::new();
                    if let Some(m) = t.params.get("sslmode").or_else(|| t.params.get("ssl-mode")) {
                        q.push(format!("{}={}", if d == Dialect::Postgres { "sslmode" } else { "ssl-mode" }, enc(m)));
                    }
                    format!("{scheme}://{auth}{}:{}/{}{}", if t.host.contains(':') { format!("[{}]", t.host) } else { t.host.clone() }, t.port, enc(&t.database), if q.is_empty() { String::new() } else { format!("?{}", q.join("&")) })
                }
            };
            let pool = sqlx::any::AnyPoolOptions::new().max_connections(2).acquire_timeout(timeout).idle_timeout(KEEP).connect(&url).await
                .map_err(|e| gateway(format!("Could not connect to the parts database: {}", short(&e.to_string()))))?;
            Conn::Any(pool)
        }
        Dialect::MsSql => {
            vet_host(&t.host, t.port).await?;
            let mut cfg = tiberius::Config::new();
            cfg.host(&t.host);
            cfg.port(t.port);
            if !t.database.is_empty() {
                cfg.database(&t.database);
            }
            cfg.authentication(tiberius::AuthMethod::sql_server(&t.user, &t.password));
            let trust = t.params.get("trustservercertificate").or_else(|| t.params.get("trust_server_certificate")).map(|v| matches!(v.to_ascii_lowercase().as_str(), "yes" | "true" | "1")).unwrap_or(false);
            if trust {
                cfg.trust_cert();
            }
            let tcp = tokio::time::timeout(timeout, tokio::net::TcpStream::connect((t.host.as_str(), t.port))).await
                .map_err(|_| gateway("The SQL Server did not answer in time."))?.map_err(|e| gateway(format!("Could not reach the SQL Server: {e}")))?;
            tcp.set_nodelay(true).ok();
            use tokio_util::compat::TokioAsyncWriteCompatExt;
            let client = tokio::time::timeout(timeout, tiberius::Client::connect(cfg, tcp.compat_write())).await
                .map_err(|_| gateway("The SQL Server did not finish the sign-in in time."))?.map_err(|e| gateway(format!("Could not sign in to the SQL Server: {}", short(&e.to_string()))))?;
            Conn::MsSql(Arc::new(tokio::sync::Mutex::new(client)))
        }
        Dialect::Odbc => {
            #[cfg(feature = "odbc")]
            {
                Conn::Odbc(t.raw.clone())
            }
            #[cfg(not(feature = "odbc"))]
            {
                return Err(bad("This connection string needs an ODBC driver, and this server has no ODBC support. Use a postgres://, mysql://, mssql:// or sqlite: connection string (the same database, without the driver), or run a server built with the odbc feature."));
            }
        }
    };
    let conn = Arc::new(conn);
    if let Ok(mut c) = cache().lock() {
        c.insert((project, key), Cached { conn: conn.clone(), dialect: t.dialect, at: Instant::now() });
    }
    Ok((conn, t.dialect))
}

fn short(s: &str) -> String {
    s.chars().take(300).collect()
}

async fn run(conn: &Conn, sql: &str, args: &[String], timeout: Duration) -> AppResult<Rows> {
    let fut = async {
        match conn {
            Conn::Any(pool) => {
                let mut q = sqlx::query(sql);
                for a in args {
                    q = q.bind(a.clone());
                }
                let rows = q.fetch_all(pool).await.map_err(|e| gateway(format!("The parts database refused the query: {}", short(&e.to_string()))))?;
                Ok(rows.iter().map(|r| {
                    let mut m = BTreeMap::new();
                    for (i, c) in r.columns().iter().enumerate() {
                        use sqlx::Column;
                        m.insert(c.name().to_string(), r.try_get::<Option<String>, _>(i).ok().flatten());
                    }
                    m
                }).collect())
            }
            Conn::MsSql(client) => {
                let mut c = client.lock().await;
                let mut q = tiberius::Query::new(sql);
                for a in args {
                    q.bind(a.clone());
                }
                let stream = q.query(&mut c).await.map_err(|e| gateway(format!("The SQL Server refused the query: {}", short(&e.to_string()))))?;
                let rows = stream.into_first_result().await.map_err(|e| gateway(short(&e.to_string())))?;
                Ok(rows.iter().map(|r| {
                    let mut m = BTreeMap::new();
                    for (i, c) in r.columns().iter().enumerate() {
                        m.insert(c.name().to_string(), r.try_get::<&str, _>(i).ok().flatten().map(str::to_string));
                    }
                    m
                }).collect())
            }
            #[cfg(feature = "odbc")]
            Conn::Odbc(cs) => odbc_query(cs.clone(), sql.to_string(), args.to_vec()).await,
        }
    };
    tokio::time::timeout(timeout, fut).await.map_err(|_| gateway("The parts database did not answer in time."))?
}

#[cfg(feature = "odbc")]
async fn odbc_query(cs: String, sql: String, args: Vec<String>) -> AppResult<Rows> {
    tokio::task::spawn_blocking(move || -> AppResult<Rows> {
        use odbc_api::{buffers::TextRowSet, ConnectionOptions, Cursor, Environment, IntoParameter, ResultSetMetadata};
        static ENV: OnceLock<Environment> = OnceLock::new();
        let env = ENV.get_or_init(|| Environment::new().expect("ODBC environment"));
        let conn = env.connect_with_connection_string(&cs, ConnectionOptions::default()).map_err(|e| gateway(format!("ODBC: {e}")))?;
        let params: Vec<_> = args.iter().map(|a| a.as_str().into_parameter()).collect();
        let mut out = Rows::new();
        if let Some(mut cursor) = conn.execute(&sql, &params[..], None).map_err(|e| gateway(format!("ODBC: {e}")))? {
            let names: Vec<String> = cursor.column_names().map_err(|e| gateway(e.to_string()))?.collect::<Result<_, _>>().map_err(|e| gateway(e.to_string()))?;
            let mut buf = TextRowSet::for_cursor(200, &mut cursor, Some(4096)).map_err(|e| gateway(e.to_string()))?;
            let mut rc = cursor.bind_buffer(&mut buf).map_err(|e| gateway(e.to_string()))?;
            while let Some(batch) = rc.fetch().map_err(|e| gateway(e.to_string()))? {
                for r in 0..batch.num_rows() {
                    let mut m = BTreeMap::new();
                    for (c, n) in names.iter().enumerate() {
                        m.insert(n.clone(), batch.at(c, r).map(|b| String::from_utf8_lossy(b).into_owned()));
                    }
                    out.push(m);
                }
            }
        }
        Ok(out)
    }).await.map_err(|e| anyhow::anyhow!(e))?
}

// ---------------------------------------------------------------- parts

/// A row as the choosers and MCP take it: KiCad's database part (DATABASE_LIB::GetSymbol): the symbol, the
/// footprints (a ';'-separated column), the description and keywords, and the fields with how they show.
pub fn part_json(lib: &Library, row: &BTreeMap<String, Option<String>>) -> Value {
    let get = |c: &str| if c.is_empty() { None } else { row.get(c).cloned().flatten() };
    let footprints: Vec<String> = get(&lib.footprints).map(|f| f.split(';').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()).unwrap_or_default();
    let truthy = |c: &str| get(c).is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "y"));
    json!({
        "library": lib.name, "key": get(&lib.key), "id": format!("{}:{}", lib.name, get(&lib.key).unwrap_or_default()),
        "symbol": get(&lib.symbols), "footprints": footprints, "description": get(&lib.properties.description), "keywords": get(&lib.properties.keywords),
        "footprintFilters": get(&lib.properties.footprint_filters),
        "excludeFromSim": truthy(&lib.properties.exclude_from_sim), "excludeFromBom": truthy(&lib.properties.exclude_from_bom), "excludeFromBoard": truthy(&lib.properties.exclude_from_board),
        "fields": lib.fields.iter().map(|f| json!({ "name": if f.name.is_empty() { &f.column } else { &f.name }, "value": get(&f.column), "visible": f.visible_on_add, "inChooser": f.visible_in_chooser, "showName": f.show_name, "inherit": f.inherit_properties })).collect::<Vec<_>>(),
    })
}

/// Read access for a project's database libraries: its members (not a visitor of a public project, who would
/// otherwise read the company's database through it).
async fn member(state: &AppState, user: &User, project: Uuid) -> AppResult<()> {
    let a = crate::access::resolve_for(&state.pool, Some(user.id), &[], project).await?.ok_or(AppError::NotFound)?;
    if a.member || a.owner || a.can_edit() {
        Ok(())
    } else {
        Err(AppError::Api(StatusCode::FORBIDDEN, "members_only", "The project's database libraries are for its members.".into()))
    }
}

/// The project's .kicad_dbl files with their configs (a file that does not parse comes back with its error).
async fn configs(state: &AppState, project: Uuid) -> AppResult<Vec<(String, Result<Config, String>)>> {
    let mut out = Vec::new();
    for d in persist::project_documents(&state.pool, project).await? {
        if !d.path.to_ascii_lowercase().ends_with(".kicad_dbl") {
            continue;
        }
        let text = persist::latest_snapshot(&state.pool, d.id).await?.map(|(_, b)| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        out.push((d.path.clone(), parse_config(&text).map_err(|e| e.to_string())));
    }
    Ok(out)
}

fn lib_name_of(path: &str, c: &Config) -> String {
    if !c.name.trim().is_empty() { c.name.trim().to_string() } else { path.rsplit('/').next().unwrap_or(path).trim_end_matches(".kicad_dbl").to_string() }
}

/// `GET /api/projects/{id}/dblibs`: the database libraries: each .kicad_dbl with its libraries (tables) and fields.
async fn list_dblibs(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    member(&state, &user, id).await?;
    let list = configs(&state, id).await?;
    Ok(Json(json!({ "dblibs": list.iter().map(|(path, c)| match c {
        Ok(c) => {
            let t = target_of(&c.source).ok();
            json!({ "path": path, "name": lib_name_of(path, c), "description": c.description, "sourceType": c.source.kind,
                "driver": t.as_ref().map(|t| format!("{:?}", t.dialect).to_lowercase()), "host": t.as_ref().map(|t| t.host.clone()).filter(|h| !h.is_empty()),
                "libraries": c.libraries.iter().map(|l| json!({ "name": l.name, "table": l.table, "fields": l.fields.iter().map(|f| if f.name.is_empty() { f.column.clone() } else { f.name.clone() }).collect::<Vec<_>>() })).collect::<Vec<_>>() })
        }
        Err(e) => json!({ "path": path, "error": e }),
    }).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct SearchQuery {
    #[serde(default)]
    q: String,
    /// a .kicad_dbl path or name; all of them when omitted
    dblib: Option<String>,
    /// one library (table) of it
    library: Option<String>,
    limit: Option<usize>,
}

fn pick<'a>(list: &'a [(String, Result<Config, String>)], want: Option<&str>) -> AppResult<Vec<(&'a String, &'a Config)>> {
    let ok: Vec<(&String, &Config)> = list.iter().filter_map(|(p, c)| c.as_ref().ok().map(|c| (p, c))).collect();
    if ok.is_empty() {
        return Err(bad(if list.is_empty() { "The project has no database library (.kicad_dbl)." } else { "The project's .kicad_dbl files do not parse; open Database Libraries to see why." }));
    }
    Ok(match want {
        Some(w) => {
            let hit: Vec<_> = ok.into_iter().filter(|(p, c)| p.as_str() == w || lib_name_of(p, c) == w).collect();
            if hit.is_empty() {
                return Err(bad(format!("There is no database library {w}.")));
            }
            hit
        }
        None => ok,
    })
}

pub async fn search_parts(state: &AppState, project: Uuid, q: &str, dblib: Option<&str>, library: Option<&str>, limit: usize) -> AppResult<Value> {
    let list = configs(state, project).await?;
    let words: Vec<String> = q.split_whitespace().take(6).map(|w| format!("%{}%", w.to_lowercase().replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))).collect();
    let limit = limit.clamp(1, 200);
    let mut parts = Vec::new();
    let mut errors = Vec::new();
    for (path, c) in pick(&list, dblib)? {
        let conn = match connect(state, project, &c.source).await { Ok(c) => c, Err(e) => { errors.push(json!({ "dblib": path, "error": e.to_string() })); continue; } };
        let timeout = Duration::from_secs(c.source.timeout_seconds.unwrap_or(5).clamp(1, 30) * 2);
        for l in c.libraries.iter().filter(|l| library.is_none_or(|w| w == l.name)) {
            let sql = search_sql(conn.1, l, words.len(), limit);
            match run(&conn.0, &sql, &search_args(conn.1, l, &words), timeout).await {
                Ok(rows) => parts.extend(rows.iter().map(|r| { let mut p = part_json(l, r); p["dblib"] = json!(lib_name_of(path, c)); p })),
                Err(e) => errors.push(json!({ "dblib": path, "library": l.name, "error": e.to_string() })),
            }
            if parts.len() >= limit {
                break;
            }
        }
    }
    parts.truncate(limit);
    Ok(json!({ "parts": parts, "errors": if errors.is_empty() { Value::Null } else { json!(errors) } }))
}

pub async fn get_part(state: &AppState, project: Uuid, id: &str, dblib: Option<&str>) -> AppResult<Value> {
    let (lname, key) = id.split_once(':').ok_or_else(|| bad("A database part is \"library:key\" (Resistors:R-0001)."))?;
    let list = configs(state, project).await?;
    for (path, c) in pick(&list, dblib)? {
        let Some(l) = c.libraries.iter().find(|l| l.name == lname) else { continue };
        let conn = connect(state, project, &c.source).await?;
        let rows = run(&conn.0, &part_sql(conn.1, l), &[key.to_string()], Duration::from_secs(10)).await?;
        let row = rows.first().ok_or_else(|| AppError::Api(StatusCode::NOT_FOUND, "no_part", format!("{lname} has no part {key}.")))?;
        let mut p = part_json(l, row);
        p["dblib"] = json!(lib_name_of(path, c));
        return Ok(p);
    }
    Err(bad(format!("No database library has a library {lname}.")))
}

async fn search(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<SearchQuery>) -> AppResult<Json<Value>> {
    member(&state, &user, id).await?;
    Ok(Json(search_parts(&state, id, &q.q, q.dblib.as_deref(), q.library.as_deref(), q.limit.unwrap_or(50)).await?))
}

#[derive(Deserialize)]
struct PartQuery {
    id: String,
    dblib: Option<String>,
}
async fn part(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<PartQuery>) -> AppResult<Json<Value>> {
    member(&state, &user, id).await?;
    Ok(Json(get_part(&state, id, &q.id, q.dblib.as_deref()).await?))
}

#[derive(Deserialize)]
struct TestBody {
    /// a .kicad_dbl's text to try before it is saved; else the project's
    config: Option<String>,
    dblib: Option<String>,
}
/// `POST /api/projects/{id}/dblibs/test`: connect and count each library's rows (editors), for the setup dialog.
async fn test(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(req): Json<TestBody>) -> AppResult<Json<Value>> {
    crate::secrets::editor(&state, &user, id).await?;
    let cfgs: Vec<(String, Config)> = match req.config.as_deref() {
        Some(text) => vec![("(unsaved)".into(), parse_config(text)?)],
        None => pick(&configs(&state, id).await?, req.dblib.as_deref())?.into_iter().map(|(p, c)| (p.clone(), c.clone())).collect(),
    };
    forget_project(id);
    let mut out = Vec::new();
    for (path, c) in cfgs {
        let r: Result<Value, AppError> = async {
            let conn = connect(&state, id, &c.source).await?;
            let mut libs = Vec::new();
            for l in &c.libraries {
                let sql = search_sql(conn.1, l, 0, 3);
                match run(&conn.0, &sql, &[], Duration::from_secs(10)).await {
                    Ok(rows) => libs.push(json!({ "library": l.name, "ok": true, "sample": rows.iter().map(|r| part_json(l, r)).collect::<Vec<_>>() })),
                    Err(e) => libs.push(json!({ "library": l.name, "ok": false, "error": e.to_string() })),
                }
            }
            Ok(json!({ "dblib": path, "driver": format!("{:?}", conn.1).to_lowercase(), "connected": true, "libraries": libs }))
        }.await;
        out.push(r.unwrap_or_else(|e| json!({ "dblib": path, "connected": false, "error": e.to_string() })));
    }
    Ok(Json(json!({ "results": out })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lib() -> Library {
        Library { name: "Resistors".into(), table: "Resistors".into(), key: "Part ID".into(), symbols: "Symbols".into(), footprints: "Footprints".into(),
            fields: vec![Field { column: "MPN".into(), name: "MPN".into(), visible_in_chooser: true, ..Default::default() }, Field { column: "Value".into(), name: "Value".into(), visible_on_add: true, ..Default::default() }],
            properties: Properties { description: "Description".into(), ..Default::default() } }
    }

    #[test]
    fn connection_strings() {
        let s = |cs: &str| target_of(&Source { connection_string: cs.into(), username: "u0".into(), password: "p0".into(), ..Default::default() }).unwrap();
        let t = s("Driver={PostgreSQL Unicode};Server=db.example.com;Port=5433;Database=parts;Uid=kicad;Pwd={a;b}");
        assert_eq!((t.dialect, t.host.as_str(), t.port, t.database.as_str(), t.user.as_str(), t.password.as_str()), (Dialect::Postgres, "db.example.com", 5433, "parts", "kicad", "a;b"));
        let t = s("Driver={ODBC Driver 18 for SQL Server};Server=sql.example.com,1444;Database=Parts;TrustServerCertificate=yes");
        assert_eq!((t.dialect, t.port, t.user.as_str()), (Dialect::MsSql, 1444, "u0"));
        assert_eq!(s("mysql://me:p%40ss@my.example.com/lib").password, "p@ss");
        assert_eq!(s("sqlite:parts.sqlite").dialect, Dialect::Sqlite);
        assert_eq!(s("Driver=SQLite3;Database=parts.db").raw, "parts.db");
        assert_eq!(s("Driver={Some Vendor};Server=x").dialect, Dialect::Odbc);
    }

    #[test]
    fn queries_quote_names_and_bind_words() {
        let l = lib();
        let q = search_sql(Dialect::Postgres, &l, 2, 50);
        assert!(q.starts_with("SELECT CAST(\"Part ID\" AS TEXT) AS \"Part ID\""), "{q}");
        assert!(q.contains("LOWER(CAST(\"MPN\" AS TEXT)) LIKE $1") && q.contains("LIKE $2") && q.ends_with("LIMIT 50"), "{q}");
        let m = search_sql(Dialect::MsSql, &l, 1, 10);
        assert!(m.starts_with("SELECT TOP 10 CAST([Part ID] AS NVARCHAR(4000))") && m.contains("@P1"), "{m}");
        assert!(search_sql(Dialect::MySql, &l, 1, 5).contains("`Description`"));
        assert!(q.contains("LIKE $1 ESCAPE '\\'"), "{q}");
        let words = vec!["%a%".to_string(), "%b%".to_string()];
        assert_eq!(search_args(Dialect::Postgres, &l, &words).len(), 2);
        assert_eq!(search_args(Dialect::Sqlite, &l, &words).len(), 2 * 4);
        assert_eq!(search_sql(Dialect::Sqlite, &l, 2, 5).matches('?').count(), 8);
        assert_eq!(quote(Dialect::Postgres, "a\"b"), "\"a\"\"b\"");
        assert!(part_sql(Dialect::Sqlite, &l).ends_with("WHERE CAST(\"Part ID\" AS TEXT) = ? LIMIT 1"));
    }

    #[test]
    fn rows_become_parts() {
        let mut r = BTreeMap::new();
        r.insert("Part ID".to_string(), Some("R-0001".to_string()));
        r.insert("Symbols".to_string(), Some("Device:R".to_string()));
        r.insert("Footprints".to_string(), Some("Resistor_SMD:R_0402_1005Metric; Resistor_SMD:R_0603_1608Metric".to_string()));
        r.insert("MPN".to_string(), Some("RC0402FR-0710KL".to_string()));
        let p = part_json(&lib(), &r);
        assert_eq!(p["id"], "Resistors:R-0001");
        assert_eq!(p["footprints"].as_array().unwrap().len(), 2);
        assert_eq!(p["fields"][0]["value"], "RC0402FR-0710KL");
    }

    #[test]
    fn config_is_kicads() {
        let c = parse_config(r#"{"meta":{"version":0},"name":"Company","description":"","source":{"type":"odbc","dsn":"","username":"","password":"","timeout_seconds":2,"connection_string":"sqlite:parts.sqlite"},
            "libraries":[{"name":"Resistors","table":"Resistors","key":"Part ID","symbols":"Symbols","footprints":"Footprints","fields":[{"column":"MPN","name":"MPN","visible_on_add":false,"visible_in_chooser":true,"show_name":false,"inherit_properties":true}],"properties":{"description":"Description","keywords":"Keywords"}}]}"#).unwrap();
        assert_eq!(c.libraries[0].fields[0].column, "MPN");
        assert!(parse_config(r#"{"libraries":[]}"#).is_err());
    }
}
