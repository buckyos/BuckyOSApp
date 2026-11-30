//! The system keychain, as a small key-value store.
//!
//! A password digest is as good as the password for signing in to the Zone (TODO R9), so nothing
//! here is ever written to a plain file. Where the platform offers no keychain (a Linux session
//! without a Secret Service) values stay in memory and are asked for again after a restart.

use std::collections::HashMap;
#[cfg(any(target_os = "macos", test))]
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

#[cfg(any(target_os = "macos", test))]
use base64::{engine::general_purpose::STANDARD, Engine};

pub trait SecretBackend: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, key: &str, value: &[u8]) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

#[cfg(test)]
#[derive(Default)]
pub struct MemoryBackend(Mutex<HashMap<String, Vec<u8>>>);

#[cfg(test)]
impl SecretBackend for MemoryBackend {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self.0.lock().expect("secrets poisoned").get(key).cloned())
    }

    fn set(&self, key: &str, value: &[u8]) -> Result<(), String> {
        self.0
            .lock()
            .expect("secrets poisoned")
            .insert(key.to_string(), value.to_vec());
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        self.0.lock().expect("secrets poisoned").remove(key);
        Ok(())
    }
}

#[cfg(any(desktop, target_os = "ios"))]
struct KeyringBackend;

#[cfg(any(desktop, target_os = "ios"))]
const KEYRING_SERVICE: &str = "com.buckyos.buckyosapp";

#[cfg(any(desktop, target_os = "ios"))]
impl SecretBackend for KeyringBackend {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, key).map_err(|e| e.to_string())?;
        match entry.get_secret() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn set(&self, key: &str, value: &[u8]) -> Result<(), String> {
        keyring::Entry::new(KEYRING_SERVICE, key)
            .and_then(|entry| entry.set_secret(value))
            .map_err(|e| e.to_string())
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, key).map_err(|e| e.to_string())?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// What a Zone's sign-in keeps: `<kind>:<account>:<zone>`.
#[cfg(any(target_os = "macos", test))]
const ZONE_KINDS: [&str; 3] = ["credential", "session", "identity"];

/// macOS asks about each keychain item on its own whenever the app's signature changes (any
/// unsigned build, or an update signed by someone else), so a Zone's sign-in is one item there:
/// `zone:<account>:<zone>`, holding its credential, session and identity. The separate items of
/// earlier versions are moved in the first time the Zone is read.
#[cfg(any(target_os = "macos", test))]
struct ZoneItems {
    inner: Arc<dyn SecretBackend>,
    /// Each Zone's item as read or last written in this run: kind → base64 value.
    zones: Mutex<HashMap<String, BTreeMap<String, String>>>,
}

#[cfg(any(target_os = "macos", test))]
impl ZoneItems {
    fn new(inner: Arc<dyn SecretBackend>) -> Self {
        Self { inner, zones: Mutex::default() }
    }

    /// `session:<account>:<zone>` → (`session`, `<account>:<zone>`); `None` for keys of no Zone.
    fn split(key: &str) -> Option<(&str, &str)> {
        let (kind, zone) = key.split_once(':')?;
        ZONE_KINDS.contains(&kind).then_some((kind, zone))
    }

    fn item_key(zone: &str) -> String {
        format!("zone:{zone}")
    }

    /// Runs `with` on the Zone's item, reading it first if this run has not. A failed read leaves
    /// the item alone: nothing is written over what could not be read.
    fn with_zone<T>(
        &self,
        zone: &str,
        with: impl FnOnce(&mut BTreeMap<String, String>) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut zones = self.zones.lock().expect("zone items poisoned");
        if !zones.contains_key(zone) {
            let item = self.read(zone)?;
            zones.insert(zone.to_string(), item);
        }
        with(zones.get_mut(zone).expect("read above"))
    }

    fn read(&self, zone: &str) -> Result<BTreeMap<String, String>, String> {
        if let Some(bytes) = self.inner.get(&Self::item_key(zone))? {
            return Ok(serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                log::warn!("[secret] a Zone's keychain item is unreadable, signing in again: {error}");
                BTreeMap::new()
            }));
        }
        let mut item = BTreeMap::new();
        for kind in ZONE_KINDS {
            if let Some(value) = self.inner.get(&format!("{kind}:{zone}"))? {
                item.insert(kind.to_string(), STANDARD.encode(value));
            }
        }
        if !item.is_empty() {
            self.write(zone, &item)?;
            for kind in ZONE_KINDS {
                if let Err(error) = self.inner.delete(&format!("{kind}:{zone}")) {
                    log::warn!("[secret] removing a moved keychain item failed: {error}");
                }
            }
        }
        Ok(item)
    }

    fn write(&self, zone: &str, item: &BTreeMap<String, String>) -> Result<(), String> {
        if item.is_empty() {
            return self.inner.delete(&Self::item_key(zone));
        }
        let bytes = serde_json::to_vec(item).map_err(|error| error.to_string())?;
        self.inner.set(&Self::item_key(zone), &bytes)
    }

    /// The item with `change` made, kept only once it is written.
    fn change(&self, zone: &str, change: impl FnOnce(&mut BTreeMap<String, String>)) -> Result<(), String> {
        self.with_zone(zone, |item| {
            let mut next = item.clone();
            change(&mut next);
            self.write(zone, &next)?;
            *item = next;
            Ok(())
        })
    }
}

#[cfg(any(target_os = "macos", test))]
impl SecretBackend for ZoneItems {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        let Some((kind, zone)) = Self::split(key) else {
            return self.inner.get(key);
        };
        self.with_zone(zone, |item| Ok(item.get(kind).and_then(|value| STANDARD.decode(value).ok())))
    }

    fn set(&self, key: &str, value: &[u8]) -> Result<(), String> {
        let Some((kind, zone)) = Self::split(key) else {
            return self.inner.set(key, value);
        };
        self.change(zone, |item| {
            item.insert(kind.to_string(), STANDARD.encode(value));
        })
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        let Some((kind, zone)) = Self::split(key) else {
            return self.inner.delete(key);
        };
        self.change(zone, |item| {
            item.remove(kind);
        })
    }
}

/// Values read once are kept in memory, so a keychain prompt or a slow backend is met at most once
/// per value and run.
#[derive(Clone)]
pub struct SecretStore {
    backend: Arc<dyn SecretBackend>,
    cache: Arc<Mutex<HashMap<String, Option<Vec<u8>>>>>,
}

impl SecretStore {
    pub fn new(backend: Arc<dyn SecretBackend>) -> Self {
        Self {
            backend,
            cache: Arc::default(),
        }
    }

    #[cfg(any(desktop, target_os = "ios"))]
    pub fn system() -> Self {
        let backend: Arc<dyn SecretBackend> = Arc::new(KeyringBackend);
        #[cfg(target_os = "macos")]
        let backend: Arc<dyn SecretBackend> = Arc::new(ZoneItems::new(backend));
        Self::new(backend)
    }

    #[cfg(test)]
    pub fn memory() -> Self {
        Self::new(Arc::new(MemoryBackend::default()))
    }

    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        if let Some(value) = self.cache.lock().expect("secret cache poisoned").get(key) {
            return value.clone();
        }
        match self.backend.get(key) {
            Ok(value) => {
                self.cache
                    .lock()
                    .expect("secret cache poisoned")
                    .insert(key.to_string(), value.clone());
                value
            }
            Err(error) => {
                log::warn!("[secret] reading the keychain failed: {error}");
                None
            }
        }
    }

    pub fn set(&self, key: &str, value: &[u8]) {
        self.cache
            .lock()
            .expect("secret cache poisoned")
            .insert(key.to_string(), Some(value.to_vec()));
        if let Err(error) = self.backend.set(key, value) {
            log::warn!("[secret] writing the keychain failed, kept in memory: {error}");
        }
    }

    pub fn delete(&self, key: &str) {
        self.cache
            .lock()
            .expect("secret cache poisoned")
            .insert(key.to_string(), None);
        if let Err(error) = self.backend.delete(key) {
            log::warn!("[secret] deleting from the keychain failed: {error}");
        }
    }

    pub fn get_json<T: serde::de::DeserializeOwned>(&self, key: &str) -> Option<T> {
        serde_json::from_slice(&self.get(key)?).ok()
    }

    pub fn set_json<T: serde::Serialize>(&self, key: &str, value: &T) {
        match serde_json::to_vec(value) {
            Ok(bytes) => self.set(key, &bytes),
            Err(error) => log::error!("[secret] encoding failed: {error}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FailingBackend;
    impl SecretBackend for FailingBackend {
        fn get(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
            Err("locked".into())
        }
        fn set(&self, _: &str, _: &[u8]) -> Result<(), String> {
            Err("locked".into())
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            Err("locked".into())
        }
    }

    const SESSION: &str = "session:did:bns:me:did:web:home.example";
    const CREDENTIAL: &str = "credential:did:bns:me:did:web:home.example";
    const IDENTITY: &str = "identity:did:bns:me:did:web:home.example";
    const ITEM: &str = "zone:did:bns:me:did:web:home.example";

    fn keys(backend: &MemoryBackend) -> Vec<String> {
        let mut keys: Vec<String> = backend.0.lock().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    }

    #[test]
    fn a_zones_sign_in_is_one_keychain_item() {
        let keychain = Arc::new(MemoryBackend::default());
        let zones = ZoneItems::new(keychain.clone());
        zones.set(CREDENTIAL, b"{\"username\":\"me\"}").unwrap();
        zones.set(SESSION, b"tokens").unwrap();
        zones.set(IDENTITY, b"who").unwrap();
        zones.set("session:did:bns:me:did:web:other.example", b"other").unwrap();
        zones.set("wallet:did:bns:me", b"wallet").unwrap();
        assert_eq!(
            keys(&keychain),
            vec!["wallet:did:bns:me", ITEM, "zone:did:bns:me:did:web:other.example"]
        );

        // as a new run reads it
        let again = ZoneItems::new(keychain.clone());
        assert_eq!(again.get(CREDENTIAL).unwrap().as_deref(), Some(b"{\"username\":\"me\"}".as_slice()));
        assert_eq!(again.get(SESSION).unwrap().as_deref(), Some(b"tokens".as_slice()));
        assert_eq!(again.get("wallet:did:bns:me").unwrap().as_deref(), Some(b"wallet".as_slice()));

        again.delete(SESSION).unwrap();
        again.delete(CREDENTIAL).unwrap();
        assert_eq!(ZoneItems::new(keychain.clone()).get(SESSION).unwrap(), None);
        again.delete(IDENTITY).unwrap();
        assert!(!keys(&keychain).contains(&ITEM.to_string()));
    }

    #[test]
    fn the_separate_items_of_earlier_versions_move_into_one() {
        let keychain = Arc::new(MemoryBackend::default());
        keychain.set(CREDENTIAL, b"credential").unwrap();
        keychain.set(SESSION, b"tokens").unwrap();
        let zones = ZoneItems::new(keychain.clone());
        assert_eq!(zones.get(IDENTITY).unwrap(), None);
        assert_eq!(keys(&keychain), vec![ITEM]);
        assert_eq!(zones.get(SESSION).unwrap().as_deref(), Some(b"tokens".as_slice()));
        assert_eq!(ZoneItems::new(keychain).get(CREDENTIAL).unwrap().as_deref(), Some(b"credential".as_slice()));
    }

    /// Reading asks the user, who said no: what is there must stay.
    struct Refused(Arc<MemoryBackend>);
    impl SecretBackend for Refused {
        fn get(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
            Err("denied".into())
        }
        fn set(&self, key: &str, value: &[u8]) -> Result<(), String> {
            self.0.set(key, value)
        }
        fn delete(&self, key: &str) -> Result<(), String> {
            self.0.delete(key)
        }
    }

    #[test]
    fn nothing_is_written_over_an_item_that_could_not_be_read() {
        let keychain = Arc::new(MemoryBackend::default());
        keychain.set(ITEM, b"{\"credential\":\"Yw==\"}").unwrap();
        let zones = ZoneItems::new(Arc::new(Refused(keychain.clone())));
        assert!(zones.set(SESSION, b"tokens").is_err());
        assert!(zones.delete(CREDENTIAL).is_err());
        assert_eq!(keychain.get(ITEM).unwrap().as_deref(), Some(b"{\"credential\":\"Yw==\"}".as_slice()));
    }

    #[test]
    fn keeps_values_in_memory_when_the_keychain_fails() {
        let store = SecretStore::new(Arc::new(FailingBackend));
        assert_eq!(store.get("a"), None);
        store.set("a", b"1");
        assert_eq!(store.get("a"), Some(b"1".to_vec()));
        store.delete("a");
        assert_eq!(store.get("a"), None);
    }
}
