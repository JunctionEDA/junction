//! Engine bundles: the two engine modules (and their .js files, which hold the EM_ASM table), a manifest naming
//! each file's SHA-256, and an Ed25519 signature of the manifest.  The desktop installs one bundle with itself (the
//! one it falls back to) and fetches newer ones from junctioneda.com; a fetched bundle is only used when its
//! signature checks against a key built into this program, every file matches the manifest, and its engines
//! answer with the interface the desktop speaks.

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

/// The public keys whose signatures make a fetched engine bundle trusted (base64 of the 32 key bytes).  The
/// secret half is the server's ENGINE_SIGNING_KEY.  With no key here no fetched bundle is ever used, and the desktop
/// keeps the engine it was installed with.  JX_ENGINE_PUBLIC_KEY at build time adds one (cargo passes it through).
pub const TRUSTED_KEYS: &[&str] = &[];

pub fn built_in_keys() -> Vec<String> {
    let mut k: Vec<String> = TRUSTED_KEYS.iter().map(|s| s.to_string()).collect();
    if let Some(extra) = option_env!("JX_ENGINE_PUBLIC_KEY") {
        k.extend(extra.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()));
    }
    k
}

pub const BOARD: &str = "junction-engine";
pub const SCHEMATIC: &str = "junction-sch-engine";

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FileEntry {
    pub sha256: String,
    pub size: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Manifest {
    pub format: u32,
    /// A name for this build of the engines (what the desktop shows in About and Preferences).
    pub version: String,
    pub abi: u32,
    pub sch_abi: u32,
    pub kicad: String,
    /// When the engines were built (ISO 8601, UTC).  A desktop only switches to a bundle built after its own engine.
    #[serde(default)]
    pub built: String,
    pub files: BTreeMap<String, FileEntry>,
}

pub fn sha256_hex(b: &[u8]) -> String {
    let d = Sha256::digest(b);
    d.iter().map(|x| format!("{x:02x}")).collect()
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

pub fn read_manifest(dir: &Path) -> Result<(Manifest, Vec<u8>)> {
    let bytes = std::fs::read(dir.join("manifest.json")).context("the bundle has no manifest.json")?;
    let m: Manifest = serde_json::from_slice(&bytes).context("manifest.json is not a manifest")?;
    if m.format != 1 {
        bail!("manifest format {} is newer than this program", m.format);
    }
    Ok((m, bytes))
}

/// Checks the signature (unless the bundle came with the program) and every file's hash.
pub fn verify(dir: &Path, signed: bool, extra_keys: &[String]) -> Result<Manifest> {
    let (m, bytes) = read_manifest(dir)?;
    if signed {
        let sig_text = std::fs::read_to_string(dir.join("manifest.sig")).context("the bundle is not signed")?;
        let sig_bytes = b64().decode(sig_text.trim()).context("manifest.sig is not base64")?;
        let sig = Signature::from_slice(&sig_bytes).map_err(|_| anyhow!("manifest.sig is not a signature"))?;
        let mut ok = false;
        for k in built_in_keys().into_iter().chain(extra_keys.iter().cloned()) {
            let Ok(kb) = b64().decode(k.trim()) else { continue };
            let Ok(kb): Result<[u8; 32], _> = kb.try_into() else { continue };
            let Ok(vk) = VerifyingKey::from_bytes(&kb) else { continue };
            if vk.verify(&bytes, &sig).is_ok() {
                ok = true;
                break;
            }
        }
        if !ok {
            bail!("the bundle's signature does not match a trusted key");
        }
    }
    for need in [format!("{BOARD}.wasm"), format!("{SCHEMATIC}.wasm")] {
        if !m.files.contains_key(&need) {
            bail!("the manifest does not name {need}");
        }
    }
    for (name, e) in &m.files {
        if name.contains('/') || name.contains('\\') || name.starts_with('.') {
            bail!("the manifest names a file outside the bundle: {name}");
        }
        let b = std::fs::read(dir.join(name)).with_context(|| format!("the bundle is missing {name}"))?;
        if b.len() as u64 != e.size || sha256_hex(&b) != e.sha256 {
            bail!("{name} does not match the manifest");
        }
    }
    Ok(m)
}

pub fn keygen() -> (String, String) {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).expect("random");
    let sk = SigningKey::from_bytes(&seed);
    (b64().encode(sk.to_bytes()), b64().encode(sk.verifying_key().to_bytes()))
}

pub fn sign(dir: &Path, secret_b64: &str) -> Result<String> {
    let (_, bytes) = read_manifest(dir)?;
    let kb: [u8; 32] = b64().decode(secret_b64.trim()).context("the key is not base64")?.try_into().map_err(|_| anyhow!("the key is not 32 bytes"))?;
    let sk = SigningKey::from_bytes(&kb);
    let sig = b64().encode(sk.sign(&bytes).to_bytes());
    std::fs::write(dir.join("manifest.sig"), format!("{sig}\n"))?;
    Ok(b64().encode(sk.verifying_key().to_bytes()))
}

/// Writes manifest.json for the engine files in a folder.
pub fn write_manifest(dir: &Path, version: &str, abi: u32, sch_abi: u32, kicad: &str, built: &str) -> Result<Manifest> {
    let mut files = BTreeMap::new();
    for stem in [BOARD, SCHEMATIC] {
        for ext in ["wasm", "js"] {
            let name = format!("{stem}.{ext}");
            let p = dir.join(&name);
            if p.is_file() {
                let b = std::fs::read(&p)?;
                files.insert(name, FileEntry { sha256: sha256_hex(&b), size: b.len() as u64 });
            }
        }
    }
    let m = Manifest { format: 1, version: version.to_string(), abi, sch_abi, kicad: kicad.to_string(), built: built.to_string(), files };
    std::fs::write(dir.join("manifest.json"), serde_json::to_vec_pretty(&m)?)?;
    Ok(m)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signs_and_checks() {
        let dir = std::env::temp_dir().join(format!("jx-bundle-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("junction-engine.wasm"), b"\0asm-board").unwrap();
        std::fs::write(dir.join("junction-sch-engine.wasm"), b"\0asm-sch").unwrap();
        write_manifest(&dir, "test", 4, 1, "10", "2026-12-01T00:00:00Z").unwrap();
        let (secret, public) = keygen();
        sign(&dir, &secret).unwrap();
        assert!(verify(&dir, true, &[]).is_err(), "an unknown key must not be trusted");
        verify(&dir, true, &[public.clone()]).unwrap();
        std::fs::write(dir.join("junction-engine.wasm"), b"\0asm-other").unwrap();
        assert!(verify(&dir, true, &[public]).is_err(), "a changed file must not pass");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
