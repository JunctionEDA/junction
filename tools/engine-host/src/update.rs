//! Desktop app updates.  junctioneda.com describes the newest release of the desktop app for one platform in a small
//! JSON manifest (the release file's name, address, size and SHA-256, as GitHub reports them) and signs it with the
//! same Ed25519 key as engine bundles.  The signed bytes start with UPDATE_DOMAIN, so an update manifest can never pass
//! for an engine bundle's manifest or the other way round.  The desktop installs a downloaded release only when
//! `verify-update` says the signature checks against a key built into this program and the file matches.

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::Path;

/// What is prefixed to an update manifest's text before it is signed.
pub const UPDATE_DOMAIN: &[u8] = b"junction-desktop-update\n";

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct UpdateManifest {
    pub format: u32,
    pub kind: String,
    pub version: String,
    pub platform: String,
    pub file: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

fn signed_bytes(manifest: &[u8]) -> Vec<u8> {
    let mut v = UPDATE_DOMAIN.to_vec();
    v.extend_from_slice(manifest);
    v
}

fn file_sha256(path: &Path) -> Result<(String, u64)> {
    use sha2::{Digest, Sha256};
    let mut f = std::fs::File::open(path).with_context(|| format!("{} is missing", path.display()))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut n = 0u64;
    loop {
        let k = f.read(&mut buf)?;
        if k == 0 {
            break;
        }
        h.update(&buf[..k]);
        n += k as u64;
    }
    Ok((h.finalize().iter().map(|x| format!("{x:02x}")).collect(), n))
}

/// Checks `dir`: update.json signed by update.sig under a trusted key, and the release file it names beside them with
/// the size and SHA-256 it gives.  `platform`, when given, must be the manifest's.
pub fn verify(dir: &Path, keys: &[String], platform: Option<&str>) -> Result<UpdateManifest> {
    let bytes = std::fs::read(dir.join("update.json")).context("there is no update.json")?;
    let m: UpdateManifest = serde_json::from_slice(&bytes).context("update.json is not an update manifest")?;
    let sig_text = std::fs::read_to_string(dir.join("update.sig")).context("the update is not signed")?;
    let sig = Signature::from_slice(&b64().decode(sig_text.trim()).context("update.sig is not base64")?)
        .map_err(|_| anyhow!("update.sig is not a signature"))?;
    let msg = signed_bytes(&bytes);
    let trusted = keys.iter().any(|k| {
        let Ok(kb) = b64().decode(k.trim()) else { return false };
        let Ok(kb): Result<[u8; 32], _> = kb.try_into() else { return false };
        let Ok(vk) = VerifyingKey::from_bytes(&kb) else { return false };
        vk.verify(&msg, &sig).is_ok()
    });
    if !trusted {
        bail!("the update's signature does not match a trusted key");
    }
    if m.format != 1 || m.kind != "desktop-update" {
        bail!("update.json is not a desktop update this program knows");
    }
    if let Some(p) = platform {
        if m.platform != p {
            bail!("the update is for {}, not {p}", m.platform);
        }
    }
    if m.file.is_empty() || m.file.contains(['/', '\\', ':']) || m.file.starts_with('.') {
        bail!("the update names a file outside its folder: {}", m.file);
    }
    let (sha, size) = file_sha256(&dir.join(&m.file))?;
    if size != m.size || !sha.eq_ignore_ascii_case(&m.sha256) {
        bail!("{} does not match the update manifest", m.file);
    }
    Ok(m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn write(dir: &Path, sk: &SigningKey, file: &[u8], tamper: impl Fn(&mut serde_json::Value)) {
        use sha2::{Digest, Sha256};
        std::fs::write(dir.join("Junction-9.9.9-macos.dmg"), file).unwrap();
        let sha: String = Sha256::digest(b"release").iter().map(|x| format!("{x:02x}")).collect();
        let mut m = serde_json::json!({ "format": 1, "kind": "desktop-update", "version": "9.9.9", "platform": "macos",
            "file": "Junction-9.9.9-macos.dmg", "url": "https://example.test/x.dmg", "size": 7, "sha256": sha });
        tamper(&mut m);
        let text = serde_json::to_vec(&m).unwrap();
        std::fs::write(dir.join("update.json"), &text).unwrap();
        std::fs::write(dir.join("update.sig"), b64().encode(sk.sign(&signed_bytes(&text)).to_bytes())).unwrap();
    }

    #[test]
    fn checks_signature_domain_and_file() {
        let dir = std::env::temp_dir().join(format!("jx-update-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let public = vec![b64().encode(sk.verifying_key().to_bytes())];

        write(&dir, &sk, b"release", |_| {});
        assert_eq!(verify(&dir, &public, Some("macos")).unwrap().version, "9.9.9");
        assert!(verify(&dir, &[], None).is_err(), "no trusted key, no update");
        assert!(verify(&dir, &public, Some("windows")).is_err(), "another platform's update");

        write(&dir, &sk, b"evil!!!", |_| {});
        assert!(verify(&dir, &public, None).is_err(), "a changed file must not pass");

        write(&dir, &sk, b"release", |m| m["file"] = "../x.dmg".into());
        assert!(verify(&dir, &public, None).is_err(), "a path must not pass");

        write(&dir, &sk, b"release", |m| m["kind"] = "engine".into());
        assert!(verify(&dir, &public, None).is_err(), "another kind must not pass");

        // a signature over the bare manifest (as engine bundles are signed) must not pass
        write(&dir, &sk, b"release", |_| {});
        let text = std::fs::read(dir.join("update.json")).unwrap();
        std::fs::write(dir.join("update.sig"), b64().encode(sk.sign(&text).to_bytes())).unwrap();
        assert!(verify(&dir, &public, None).is_err(), "an engine-style signature must not pass");

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
