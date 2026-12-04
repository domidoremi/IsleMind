pub mod authority;
pub mod client;
pub mod crypto;
pub mod cursor;
pub mod drafts;
mod materialize;
pub mod pairing;
pub mod phone;
pub mod store;
pub mod transport;
pub use desktop_link_protocol as protocol;

pub fn new_id() -> String {
    hex::encode(rand::random::<[u8; 16]>())
}
pub fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
