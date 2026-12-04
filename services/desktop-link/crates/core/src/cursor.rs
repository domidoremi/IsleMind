//! Short-lived cursors bind the authenticated reader, query and authoritative revision.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    reader: String,
    query: String,
    revision: String,
    offset: usize,
    expires: u64,
}
pub struct Cursors(Zeroizing<[u8; 32]>);

#[derive(Debug)]
pub struct ExpiredCursor;
impl std::fmt::Display for ExpiredCursor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("cursor expired")
    }
}
impl std::error::Error for ExpiredCursor {}
impl Default for Cursors {
    fn default() -> Self {
        Self(Zeroizing::new(rand::random()))
    }
}
impl Cursors {
    pub fn offset(&self, token: &str, reader: &str, query: &str, revision: &str) -> Result<usize> {
        if token.is_empty() {
            return Ok(0);
        }
        ensure!(token.len() <= 512, "cursor bound");
        let (body, tag) = token.split_once('.').context("cursor")?;
        let bytes = URL_SAFE_NO_PAD.decode(body)?;
        let tag = URL_SAFE_NO_PAD.decode(tag)?;
        let mut mac = Hmac::<Sha256>::new_from_slice(self.0.as_ref())?;
        mac.update(&bytes);
        mac.verify_slice(&tag)?;
        let c: Cursor = serde_json::from_slice(&bytes)?;
        ensure!(
            c.reader == binding(reader)
                && c.query == binding(query)
                && c.revision == binding(revision),
            "foreign cursor"
        );
        if c.expires <= crate::unix_ms() {
            return Err(ExpiredCursor.into());
        }
        Ok(c.offset)
    }
    pub fn issue(
        &self,
        reader: &str,
        query: &str,
        revision: &str,
        offset: usize,
    ) -> Result<String> {
        self.issue_expiring_at(reader, query, revision, offset, crate::unix_ms() + 120000)
    }
    pub fn issue_expiring_at(
        &self,
        reader: &str,
        query: &str,
        revision: &str,
        offset: usize,
        expires: u64,
    ) -> Result<String> {
        let bytes = serde_json::to_vec(&Cursor {
            reader: binding(reader),
            query: binding(query),
            revision: binding(revision),
            offset,
            expires,
        })?;
        let mut mac = Hmac::<Sha256>::new_from_slice(self.0.as_ref())?;
        mac.update(&bytes);
        let token = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(bytes),
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        );
        ensure!(token.len() <= 512, "cursor bound");
        Ok(token)
    }
}
fn binding(value: &str) -> String {
    hex::encode(crate::protocol::hash(
        b"IsleMind/desktop-link/cursor-binding/v1",
        value.as_bytes(),
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cursor_cannot_cross_reader_query_revision_or_restart() {
        let a = Cursors::default();
        let t = a.issue("p:e", "model:s:1", "revision1", 32).unwrap();
        assert_eq!(a.offset(&t, "p:e", "model:s:1", "revision1").unwrap(), 32);
        for (p, q, r) in [
            ("q:e", "model:s:1", "revision1"),
            ("p:e", "model:s:2", "revision1"),
            ("p:e", "model:s:1", "revision2"),
        ] {
            assert!(a.offset(&t, p, q, r).is_err());
        }
        assert!(Cursors::default()
            .offset(&t, "p:e", "model:s:1", "revision1")
            .is_err());
    }
}
