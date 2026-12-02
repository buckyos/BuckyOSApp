//! The owner's consent to one restore (§3.10 of the TODO): an EdDSA JWT of the active identity that
//! node_updater checks against the owner key inside the backup.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::{AppHandle, Runtime};

use crate::error::{CommandErrors, CommandResult};

pub const PURPOSE: &str = "buckyos.backup.restore";
/// node_updater takes no proof that lives longer.
pub const LIFETIME_SECS: u64 = 600;

pub fn claims(backup_id: &str, zone_did: &str, owner_did: &str, now: u64) -> Value {
    json!({
        "purpose": PURPOSE,
        "backup_id": backup_id,
        "zone_did": zone_did,
        "owner_did": owner_did,
        "iat": now,
        "exp": now + LIFETIME_SECS,
    })
}

/// A proof on disk; it goes with this value unless it is kept for a command the user runs.
pub struct ProofFile {
    path: PathBuf,
    keep: bool,
}

impl ProofFile {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn keep(mut self) -> PathBuf {
        self.keep = true;
        self.path.clone()
    }
}

impl Drop for ProofFile {
    fn drop(&mut self) {
        if !self.keep {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Signs the proof with the active identity (the wallet password unlocks it) and writes it where
/// only this user can read it. With `device_doc` (inspect asked for the device document again for
/// this node's edition) the same unlock also signs that document.
pub fn write<R: Runtime>(
    app: &AppHandle<R>,
    password: String,
    backup_id: &str,
    zone_did: &str,
    owner_did: &str,
) -> CommandResult<ProofFile> {
    Ok(write_with_device_doc(app, password, backup_id, zone_did, owner_did, None)?.0)
}

pub fn write_with_device_doc<R: Runtime>(
    app: &AppHandle<R>,
    password: String,
    backup_id: &str,
    zone_did: &str,
    owner_did: &str,
    device_doc: Option<&Value>,
) -> CommandResult<(ProofFile, Option<ProofFile>)> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| CommandErrors::internal(error.to_string()))?
        .as_secs();
    let mut payloads = vec![claims(backup_id, zone_did, owner_did, now)];
    payloads.extend(device_doc.cloned());
    let mut tokens = crate::did::sign_json_with_active_did(app.clone(), password, payloads, None)?.into_iter();
    let proof = save("owner-proof", tokens.next().flatten().ok_or_else(|| CommandErrors::jwt_failed("owner proof"))?)?;
    let document = match device_doc {
        Some(_) => Some(save(
            "device-doc",
            tokens.next().flatten().ok_or_else(|| CommandErrors::jwt_failed("device document"))?,
        )?),
        None => None,
    };
    Ok((proof, document))
}

fn save(kind: &str, token: String) -> CommandResult<ProofFile> {
    let path = std::env::temp_dir().join(format!("buckyos-{kind}-{}.jwt", ulid::Ulid::new()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = ProofFile { path, keep: false };
    options
        .open(file.path())
        .and_then(|mut out| out.write_all(token.as_bytes()))
        .map_err(|error| CommandErrors::internal(format!("writing the {kind} failed: {error}")))?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
    use name_lib::{OwnerDocument, OwnerWallet, DID};
    use std::collections::HashMap;
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    const WORDS: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    /// The owner key of those words (did/commands.rs has the same vector).
    const OWNER_X: &str = "TFCczaH036J93MRNk0bMMy5zpAha29uNOO7WgcWnrWo";

    /// Its own identifier, so its wallet is not the one the tests of did/ use.
    fn app() -> tauri::App<MockRuntime> {
        let mut context = mock_context(noop_assets());
        context.config_mut().identifier = "org.buckyos.app.test.node-backup-proof".into();
        mock_builder()
            .plugin(tauri_plugin_store::Builder::default().build())
            .build(context)
            .unwrap()
    }

    fn owner_document(name: &str) -> String {
        let bucky = name_lib::derive_bucky_key_from_mnemonic(WORDS, None, 0).unwrap();
        let evm = name_lib::derive_evm_key_from_mnemonic(WORDS, None, 0).unwrap();
        let mut owner = OwnerDocument::new(
            DID::new("bns", name),
            name.to_string(),
            "Proof Test".to_string(),
            serde_json::from_value(bucky.public_jwk).unwrap(),
        );
        owner.avatar = Some("dicebear:proof-test".to_string());
        owner.wallets = HashMap::from([(
            "main".to_string(),
            OwnerWallet { wallet_type: "eth".to_string(), address: evm.address },
        )]);
        serde_json::to_string(&owner).unwrap()
    }

    #[test]
    fn the_proof_verifies_with_the_owner_key_and_says_what_it_is_for() {
        let app = app();
        let handle = app.handle();
        let store = crate::did::store::open_store(handle).unwrap();
        crate::did::store::save_vault(handle, &store, &crate::did::store::VaultStore::default()).unwrap();
        let words = WORDS.split(' ').map(str::to_string).collect();
        crate::did::import_did(handle.clone(), "password123".into(), words, owner_document("proofowner")).unwrap();

        assert!(matches!(
            write(handle, "wrong".into(), "b1", "did:web:z", "did:bns:proofowner"),
            Err(CommandErrors::InvalidPassword)
        ));

        let proof = write(handle, "password123".into(), "b1", "did:web:alice.example.com", "did:bns:proofowner").unwrap();
        let path = proof.path().to_path_buf();
        let token = std::fs::read_to_string(&path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let mut validation = Validation::new(Algorithm::EdDSA);
        validation.set_required_spec_claims(&["exp", "iat"]);
        let claims = decode::<Value>(&token, &DecodingKey::from_ed_components(OWNER_X).unwrap(), &validation)
            .unwrap()
            .claims;
        assert_eq!(claims["purpose"], PURPOSE);
        assert_eq!(claims["backup_id"], "b1");
        assert_eq!(claims["zone_did"], "did:web:alice.example.com");
        assert_eq!(claims["owner_did"], "did:bns:proofowner");
        let (iat, exp) = (claims["iat"].as_u64().unwrap(), claims["exp"].as_u64().unwrap());
        assert_eq!(exp - iat, LIFETIME_SECS);

        drop(proof);
        assert!(!path.exists());

        let kept = write(handle, "password123".into(), "b1", "did:web:z", "did:bns:proofowner").unwrap().keep();
        assert!(kept.exists());
        std::fs::remove_file(kept).unwrap();

        // The device document inspect returned is signed as it is, with the same unlock.
        let doc = serde_json::json!({"id": "did:web:ood1.alice.example.com", "name": "ood1", "support_container": false, "iat": 5, "exp": 4000000000u64});
        let (proof, signed) =
            write_with_device_doc(handle, "password123".into(), "b1", "did:web:z", "did:bns:proofowner", Some(&doc)).unwrap();
        let signed = signed.unwrap();
        let token = std::fs::read_to_string(signed.path()).unwrap();
        let claims = decode::<Value>(&token, &DecodingKey::from_ed_components(OWNER_X).unwrap(), &validation).unwrap().claims;
        assert_eq!(claims, doc);
        let (proof_path, doc_path) = (proof.path().to_path_buf(), signed.path().to_path_buf());
        drop((proof, signed));
        assert!(!proof_path.exists() && !doc_path.exists());
    }
}
