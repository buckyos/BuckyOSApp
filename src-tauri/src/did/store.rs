use serde::{Deserialize, Serialize};
use std::io::ErrorKind;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_store::{Error as StoreError, Store, StoreExt};
use ulid::Ulid;

use super::domain::{BtcAddress, DidInfo, SnStatusInfo, WalletCollection};
use crate::error::{CommandErrors, CommandResult};

// 固定使用主网，后续可以抽象为配置项。
pub const NETWORK: bitcoin::Network = bitcoin::Network::Bitcoin;
pub const STORE_KEY: &str = "vault";
const DID_PREFIX: &str = "did:bk:1:";
const VAULT_VERSION: u32 = 2;
/// What to do about a vault written by a build before the first official release.
const PRE_RELEASE_DATA_HINT: &str = "Incompatible data: it was written by a pre-release build of BuckyOS. Uninstall BuckyOS completely, including its data, then install the official release.";

pub fn new_did_id() -> String {
    format!("{}{}", DID_PREFIX, Ulid::new())
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct EncryptedSeed {
    pub kdf_iter: u32,
    pub kdf_salt_hex: String,
    pub cipher_nonce_hex: String,
    pub cipher_hex: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StoredDid {
    pub id: String,
    pub nickname: String,
    pub seed: EncryptedSeed,
    #[serde(default)]
    pub wallets: WalletCollection,
    /// Public BNS owner document. The mnemonic remains encrypted in `seed`;
    /// this document intentionally stays as plain JSON for exact recovery.
    #[serde(default)]
    pub owner_document: Option<String>,
    #[serde(default)]
    pub sn_status: Option<SnStatusInfo>,
}

impl StoredDid {
    /// The DID other parties know (`did:bns:…`), else the local id.
    pub fn account(&self) -> String {
        self.owner_document
            .as_ref()
            .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())
            .and_then(|document| document.get("id")?.as_str().map(str::to_string))
            .unwrap_or_else(|| self.id.clone())
    }

    /// The name this identity is registered with; the user name of its own Zones.
    pub fn sn_username(&self) -> Option<String> {
        self.sn_status
            .as_ref()
            .and_then(|status| status.username.clone())
            .filter(|name| !name.trim().is_empty())
    }

    pub fn to_info(&self) -> DidInfo {
        let mut btc_addresses: Vec<BtcAddress> = self
            .wallets
            .btc
            .values()
            .flat_map(|series| series.entries.clone())
            .collect();
        btc_addresses
            .sort_by(|a, b| (a.address_type as u8, a.index).cmp(&(b.address_type as u8, b.index)));

        let mut eth_addresses = self.wallets.eth.entries.clone();
        eth_addresses.sort_by_key(|entry| entry.index);

        let mut bucky_wallets = self.wallets.bucky.entries.clone();
        bucky_wallets.sort_by_key(|entry| entry.index);

        DidInfo {
            id: self.id.clone(),
            nickname: self.nickname.clone(),
            btc_addresses,
            eth_addresses,
            bucky_wallets,
            owner_document: self
                .owner_document
                .as_ref()
                .and_then(|json| serde_json::from_str(json).ok()),
            sn_status: self.sn_status.clone(),
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct VaultStore {
    version: u32,
    pub active_did: Option<String>,
    #[serde(default)]
    pub dids: Vec<StoredDid>,
}

impl VaultStore {
    /// The active identity as the key of everything the client keeps per account.
    pub fn active_account(&self) -> Option<String> {
        let active = self.active_did.as_ref()?;
        self.dids.iter().find(|did| &did.id == active).map(StoredDid::account)
    }
}

impl Default for VaultStore {
    fn default() -> Self {
        Self {
            version: VAULT_VERSION,
            active_did: None,
            dids: Vec::new(),
        }
    }
}

pub type AppStore<R> = std::sync::Arc<Store<R>>;

pub fn open_store<R: Runtime>(app_handle: &AppHandle<R>) -> CommandResult<AppStore<R>> {
    app_handle
        .store("wallet.store")
        .map_err(|e| CommandErrors::store_unavailable(e.to_string()))
}

pub fn load_vault<R: Runtime>(store: &AppStore<R>) -> CommandResult<VaultStore> {
    match store.reload() {
        Ok(_) => {}
        Err(StoreError::Io(io_err)) if io_err.kind() == ErrorKind::NotFound => {
            return Ok(VaultStore::default());
        }
        Err(err) => return Err(CommandErrors::store_unavailable(err.to_string())),
    }

    let vault = match store.get(STORE_KEY) {
        Some(value) => serde_json::from_value::<VaultStore>(value)
            .map_err(|e| CommandErrors::vault_corrupted(e.to_string())),
        None => Ok(VaultStore::default()),
    }?;
    if vault.version < VAULT_VERSION {
        return Err(CommandErrors::vault_corrupted(format!(
            "vault: found version {}, expected {VAULT_VERSION}. {PRE_RELEASE_DATA_HINT}",
            vault.version
        )));
    }

    Ok(vault)
}

/// Writes the vault; the remembered active account is read again afterwards.
pub fn save_vault<R: Runtime>(app_handle: &AppHandle<R>, store: &AppStore<R>, vault: &VaultStore) -> CommandResult<()> {
    let saved = serde_json::to_value(vault)
        .map_err(|e| CommandErrors::vault_corrupted(e.to_string()))
        .and_then(|value| {
            store.set(STORE_KEY.to_string(), value);
            store
                .save()
                .map_err(|e| CommandErrors::store_unavailable(e.to_string()))
        });
    // Also when saving failed: the store in memory has the new vault.
    remembered(app_handle).writes.fetch_add(1, Ordering::AcqRel);
    saved
}

/// The active account as last read, and how many writes of the vault there had been before.
#[derive(Default)]
struct RememberedAccount {
    writes: AtomicU64,
    read: Mutex<Option<(u64, Option<String>)>>,
}

fn remembered<R: Runtime>(app_handle: &AppHandle<R>) -> tauri::State<'_, RememberedAccount> {
    if app_handle.try_state::<RememberedAccount>().is_none() {
        app_handle.manage(RememberedAccount::default());
    }
    app_handle.state::<RememberedAccount>()
}

/// The active account, read from the vault only after it was written. Every call of a page's bridge
/// asks for it (a scrolling page once a frame), and opening the store resolves the app's data folder,
/// which on Android waits for the UI thread; the vault itself changes only through `save_vault`.
pub fn active_account<R: Runtime>(app_handle: &AppHandle<R>) -> Option<String> {
    let memo = remembered(app_handle);
    // Counted before reading: a write meanwhile leaves the answer to be read again.
    let writes = memo.writes.load(Ordering::Acquire);
    if let Some((at, account)) = memo.read.lock().expect("remembered account poisoned").as_ref() {
        if *at == writes {
            return account.clone();
        }
    }
    let account = load_vault(&open_store(app_handle).ok()?).ok()?.active_account();
    *memo.read.lock().expect("remembered account poisoned") = Some((writes, account.clone()));
    account
}
