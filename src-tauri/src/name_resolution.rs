use std::path::PathBuf;
use std::sync::Arc;

use buckyos_kit::BuckyOSMachineConfig;
use name_lib::{DidDocType, EncodedDocument, DID};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tokio::sync::OnceCell;

use crate::config::get_service_endpoints;
use crate::error::{CommandErrors, CommandResult};

static NAME_CLIENT: OnceCell<name_client::NameClient> = OnceCell::const_new();

/// IPC representation of buckyos-websdk's `namelib.EncodedDocument`.
///
/// Rust's externally-tagged enum would serialize as `{ "JsonLd": ... }` or
/// `{ "Jwt": ... }`, which is intentionally converted here to the WebSDK's
/// discriminated union shape.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum WebEncodedDocument {
    Json { value: Value },
    Jwt { jwt: String },
}

impl From<EncodedDocument> for WebEncodedDocument {
    fn from(document: EncodedDocument) -> Self {
        match document {
            EncodedDocument::JsonLd(value) => Self::Json { value },
            EncodedDocument::Jwt(jwt) => Self::Jwt { jwt },
        }
    }
}

fn name_client_config(
    machine_config: Option<BuckyOSMachineConfig>,
    app_bns_url: &str,
) -> BuckyOSMachineConfig {
    // The DID HTTP resolver is independent of the Web3 hostname bridge.
    // Prefer an explicit machine resolver; otherwise use the App BNS endpoint.
    let bns_host = machine_config
        .as_ref()
        .and_then(|config| config.bns_host.as_deref())
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .unwrap_or(app_bns_url)
        .to_string();
    let mut machine_config = machine_config.unwrap_or_default();
    let bns_resolver = if machine_config.force_https
        || bns_host.starts_with("http://")
        || bns_host.starts_with("https://")
    {
        bns_host
    } else {
        format!("http://{bns_host}")
    };
    machine_config.bns_host = Some(bns_resolver);
    machine_config
}

/// `state_dir`: where name-client keeps what it has resolved. Its own default is BuckyOS's data directory, which is
/// absent on a phone and may not be the user's to write on a computer; it fails every resolution there.
async fn open_name_client(
    config: &BuckyOSMachineConfig,
    state_dir: Option<PathBuf>,
) -> Result<name_client::NameClient, name_lib::NSError> {
    use name_client::{CacheBackend, NameClient, NameClientConfig};

    let mut options = NameClientConfig::default();
    match state_dir {
        Some(dir) => options.local_cache_dir = Some(dir.to_string_lossy().into_owned()),
        None => options.cache_backend = CacheBackend::Memory,
    }
    let _ = name_lib::KNOWN_WEB3_BRIDGE_CONFIG.set(config.web3_bridge.clone());
    let client = NameClient::new(options);
    register_sources(&client, config)?;
    client
        .add_dns_provider(Box::new(name_client::DnsProvider::new(None)))
        .await;
    Ok(client)
}

/// The sources of name-client's `register_default_sources`, with the App's BNS endpoint.
fn register_sources(
    client: &name_client::NameClient,
    config: &BuckyOSMachineConfig,
) -> Result<(), name_lib::NSError> {
    use name_client::{BaseHttpProvider, BnsProvider, DnsProvider, Source, WebProvider};

    let bns = BnsProvider::new_with_config(serde_json::json!({ "bns_host": config.bns_host }))?;
    client.set_method_authority("bns", Arc::new(bns));
    client.add_method_normal("bns", Arc::new(WebProvider::new()));
    client.set_method_authority("web", Arc::new(WebProvider::new()));
    let sn = config
        .web3_bridge
        .get("sn")
        .map(|host| Arc::new(BaseHttpProvider::new(host).with_id("sn-resolver")) as Arc<dyn Source>);
    for method in ["bns", "web"] {
        client.add_zone_bootstrap_normal(method, Arc::new(DnsProvider::new(None)));
        if let Some(sn) = &sn {
            client.add_method_normal(method, sn.clone());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn resolve_did(
    app_handle: AppHandle<impl tauri::Runtime>,
    did: String,
    doc_type: Option<String>,
) -> CommandResult<WebEncodedDocument> {
    let did = did.trim();
    let mut did_parts = did.splitn(3, ':');
    if did_parts.next() != Some("did")
        || !matches!(did_parts.next(), Some(part) if !part.is_empty())
        || !matches!(did_parts.next(), Some(part) if !part.is_empty())
    {
        return Err(CommandErrors::internal("invalid_did"));
    }
    let did = DID::from_str(did)
        .map_err(|error| CommandErrors::internal(format!("invalid_did: {error}")))?;
    let doc_type = doc_type
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(DidDocType::from);

    let endpoints = get_service_endpoints(app_handle.clone())?;
    let config = name_client_config(
        BuckyOSMachineConfig::load_machine_config(),
        &endpoints.bns_api_url,
    );
    let state_dir = app_handle
        .path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join("did_docs"));
    let client = NAME_CLIENT
        .get_or_try_init(|| open_name_client(&config, state_dir))
        .await
        .map_err(|error| CommandErrors::internal(format!("name_client_init_failed: {error}")))?;

    match client.resolve_did(&did, doc_type).await {
        Ok(document) => Ok(WebEncodedDocument::from(document)),
        Err(name_lib::NSError::NotFound(error)) => Err(CommandErrors::not_found(format!(
            "resolve_did_not_found: {error}"
        ))),
        Err(error) => Err(CommandErrors::internal(format!(
            "resolve_did_failed: {error}"
        ))),
    }
}

/// The document as JSON, whatever form it is published in.
pub async fn resolve_document(
    app_handle: &AppHandle<impl tauri::Runtime>,
    did: &str,
    doc_type: Option<&str>,
) -> CommandResult<Value> {
    let encoded = resolve_did(
        app_handle.clone(),
        did.to_string(),
        doc_type.map(str::to_string),
    )
    .await?;
    let document = match encoded {
        WebEncodedDocument::Json { value } => EncodedDocument::JsonLd(value),
        WebEncodedDocument::Jwt { jwt } => EncodedDocument::Jwt(jwt),
    };
    document
        .to_json_value()
        .map_err(|error| CommandErrors::internal(format!("resolve_did_failed: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn serializes_json_document_as_websdk_encoded_document() {
        let document = WebEncodedDocument::from(EncodedDocument::JsonLd(json!({
            "id": "did:bns:alice"
        })));

        assert_eq!(
            serde_json::to_value(document).unwrap(),
            json!({
                "type": "json",
                "value": { "id": "did:bns:alice" }
            })
        );
    }

    #[test]
    fn serializes_jwt_document_as_websdk_encoded_document() {
        let document = WebEncodedDocument::from(EncodedDocument::Jwt("a.b.c".to_string()));

        assert_eq!(
            serde_json::to_value(document).unwrap(),
            json!({ "type": "jwt", "jwt": "a.b.c" })
        );
    }

    #[test]
    fn uses_machine_bns_host_for_the_name_client_resolver() {
        let machine_config = serde_json::from_value::<BuckyOSMachineConfig>(json!({
            "web3_bridge": {
                "bns": "web3.devtests.org",
                "eth": "eth.devtests.org"
            },
            "bns_host": "bns.devtests.org"
        }))
        .unwrap();

        let config = name_client_config(Some(machine_config), "https://bns.buckyos.ai");

        assert_eq!(config.bns_host.as_deref(), Some("bns.devtests.org"));
        assert_eq!(
            config.web3_bridge.get("bns").map(String::as_str),
            Some("web3.devtests.org")
        );
        assert_eq!(
            config.web3_bridge.get("eth").map(String::as_str),
            Some("eth.devtests.org")
        );
    }

    #[test]
    fn uses_http_when_machine_config_disables_forced_https() {
        let machine_config = serde_json::from_value::<BuckyOSMachineConfig>(json!({
            "web3_bridge": {
                "bns": "web3.devtests.org"
            },
            "bns_host": "bns.devtests.org",
            "force_https": false
        }))
        .unwrap();

        let config = name_client_config(Some(machine_config), "https://bns.buckyos.ai");

        assert_eq!(config.bns_host.as_deref(), Some("http://bns.devtests.org"));
    }

    #[test]
    fn missing_machine_config_uses_the_app_bns_endpoint() {
        let config = name_client_config(None, "https://bns.buckyos.ai");
        assert_eq!(config.bns_host.as_deref(), Some("https://bns.buckyos.ai"));
        assert_eq!(
            config.web3_bridge.get("bns").map(String::as_str),
            Some("web3.buckyos.ai")
        );
    }

    #[test]
    fn missing_or_blank_machine_bns_host_uses_the_configured_app_endpoint() {
        for bns_host in [None, Some(""), Some("   ")] {
            let machine_config = serde_json::from_value::<BuckyOSMachineConfig>(json!({
                "bns_host": bns_host,
                "web3_bridge": { "bns": "web3.devtests.org", "eth": "eth.devtests.org" }
            }))
            .unwrap();
            let config = name_client_config(Some(machine_config), "https://bns.devtests.org");
            assert_eq!(config.bns_host.as_deref(), Some("https://bns.devtests.org"));
            assert_eq!(
                config.web3_bridge.get("bns").map(String::as_str),
                Some("web3.devtests.org")
            );
            assert_eq!(
                config.web3_bridge.get("eth").map(String::as_str),
                Some("eth.devtests.org")
            );
        }
    }

    /// A resolver on this machine: the owner document of the one name asked for.
    fn owner_resolver(name: &str) -> String {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let owner = json!({ "didDocument": {
            "@context": ["https://www.w3.org/ns/did/v1", "https://buckyos.org/ns/owner/v1"],
            "id": format!("did:bns:{name}"), "name": name, "display_name": name, "exp": 2112119144u64, "iat": 1796759656u64,
            "verificationMethod": [{ "type": "Ed25519VerificationKey2020", "id": "#main_key", "controller": format!("did:bns:{name}"),
                "publicKeyJwk": { "kty": "OKP", "crv": "Ed25519", "x": "lV-BnqdX-6Hwuaix977t9OkUpH41h_1cIv3ZRBTXwXY" } }],
            "authentication": ["#main_key"], "assertion_method": ["#main_key"], "capabilityInvocation": ["#main_key"]
        } })
        .to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut request = [0u8; 4096];
                let _ = stream.read(&mut request);
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{owner}",
                    owner.len()
                );
            }
        });
        address
    }

    #[tokio::test]
    async fn resolves_with_its_own_state_directory_and_without_any() {
        let resolver = owner_resolver("app-state-dir-test");
        let config = name_client_config(None, &resolver);
        let did = DID::from_str("did:bns:app-state-dir-test").unwrap();
        let dir = std::env::temp_dir().join(format!("buckyosapp-did-docs-{}", std::process::id()));
        for state_dir in [Some(dir.clone()), None] {
            let client = open_name_client(&config, state_dir).await.unwrap();
            let document = client
                .resolve_did(&did, Some(DidDocType::from("owner".to_string())))
                .await
                .unwrap();
            assert_eq!(document.to_json_value().unwrap()["name"], "app-state-dir-test");
        }
        assert!(dir.join("results/host").is_dir());
        let _ = std::fs::remove_dir_all(dir);
    }
}
