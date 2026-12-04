use anyhow::{ensure, Context, Result};
use desktop_link_core::{
    crypto::{protect, unprotect, Identity},
    store::Store,
};
use std::{io::Write, path::Path};
use zeroize::Zeroizing;

pub struct HostKeys {
    pub identity: Identity,
    pub control: Zeroizing<Vec<u8>>,
    pub events: Zeroizing<Vec<u8>>,
}
impl HostKeys {
    pub fn load_or_create(directory: &Path) -> Result<Self> {
        std::fs::create_dir_all(directory)?;
        let file = directory.join("keys.dpapi");
        if !file.exists() {
            ensure!(
                !directory.join("control.db").exists() && !directory.join("events.db").exists(),
                "database exists without keys; explicit reset required"
            );
            let identity = Identity::generate()?;
            let mut raw = Zeroizing::new(Vec::with_capacity(128));
            raw.extend(identity.private_bytes());
            raw.extend(&identity.public);
            raw.extend(rand::random::<[u8; 32]>());
            raw.extend(rand::random::<[u8; 32]>());
            let wrapped = protect(&raw)?;
            let mut output = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&file)?;
            output.write_all(&wrapped)?;
            output.sync_all()?;
        }
        let raw = unprotect(&std::fs::read(file)?)?;
        ensure!(raw.len() == 128, "protected key record size");
        Ok(Self {
            identity: Identity::from_private(raw[..32].to_vec(), raw[32..64].to_vec())?,
            control: Zeroizing::new(raw[64..96].to_vec()),
            events: Zeroizing::new(raw[96..].to_vec()),
        })
    }
    pub fn open_store(&self, directory: &Path) -> Result<Store> {
        Store::open(directory, &self.control, &self.events).context("remote store unavailable")
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn existing_sqlcipher_without_dpapi_record_refuses_key_creation() {
        let directory = tempfile::tempdir().unwrap();
        let keys = HostKeys::load_or_create(directory.path()).unwrap();
        let store = keys.open_store(directory.path()).unwrap();
        store
            .set_metadata("reopen-witness", b"synthetic-data")
            .unwrap();
        drop(store);
        drop(keys);
        let keys = HostKeys::load_or_create(directory.path()).unwrap();
        assert_eq!(
            keys.open_store(directory.path())
                .unwrap()
                .metadata("reopen-witness")
                .unwrap()
                .unwrap(),
            b"synthetic-data"
        );
        drop(keys);
        let database = directory.path().join("control.db");
        let before = std::fs::read(&database).unwrap();
        let record = directory.path().join("keys.dpapi");
        std::fs::rename(&record, directory.path().join("keys.test-held")).unwrap();
        assert!(HostKeys::load_or_create(directory.path()).is_err());
        assert!(!record.exists());
        assert_eq!(std::fs::read(database).unwrap(), before);
    }
}
