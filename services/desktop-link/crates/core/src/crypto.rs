#[cfg(not(windows))]
use anyhow::bail;
use anyhow::{ensure, Context, Result};
use snow::{Builder, HandshakeState, TransportState};
use zeroize::Zeroizing;

pub const PAIR_PATTERN: &str = "Noise_XXpsk3_25519_ChaChaPoly_SHA256";
pub const AUTH_PATTERN: &str = "Noise_IK_25519_ChaChaPoly_SHA256";

pub struct Identity {
    private: Zeroizing<Vec<u8>>,
    pub public: Vec<u8>,
}
impl Identity {
    pub fn generate() -> Result<Self> {
        let key = Builder::new(AUTH_PATTERN.parse()?).generate_keypair()?;
        Ok(Self {
            private: Zeroizing::new(key.private),
            public: key.public,
        })
    }
    pub fn from_private(private: Vec<u8>, public: Vec<u8>) -> Result<Self> {
        ensure!(
            private.len() == 32 && public.len() == 32,
            "identity key length"
        );
        Ok(Self {
            private: Zeroizing::new(private),
            public,
        })
    }
    pub fn private_bytes(&self) -> &[u8] {
        &self.private
    }
    pub fn paired(&self, peer: &[u8], initiator: bool) -> Result<HandshakeState> {
        ensure!(peer.len() == 32, "missing pinned peer");
        let b = Builder::new(AUTH_PATTERN.parse()?)
            .local_private_key(&self.private)?
            .remote_public_key(peer)?;
        Ok(if initiator {
            b.build_initiator()?
        } else {
            b.build_responder()?
        })
    }
    pub fn pairing(&self, psk: &[u8; 32], initiator: bool) -> Result<HandshakeState> {
        let b = Builder::new(PAIR_PATTERN.parse()?)
            .local_private_key(&self.private)?
            .psk(3, psk)?;
        Ok(if initiator {
            b.build_initiator()?
        } else {
            b.build_responder()?
        })
    }
    pub fn accept_paired(&self) -> Result<HandshakeState> {
        Ok(Builder::new(AUTH_PATTERN.parse()?)
            .local_private_key(&self.private)?
            .build_responder()?)
    }
}
pub fn sas(hash: &[u8]) -> Result<String> {
    let first: [u8; 4] = hash.get(..4).context("handshake hash")?.try_into()?;
    Ok(format!("{:08}", u32::from_be_bytes(first) % 100_000_000))
}

/// Public synthetic RFC 7748 keys and fixed ephemeral values, solely for cross-ABI diagnostics.
/// No runtime identity, wrapping key, session state or credential participates in this vector.
pub fn offline_conformance_digest() -> Result<String> {
    use prost::Message;
    let alice = hex::decode("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")?;
    let bob = hex::decode("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb")?;
    let bob_public =
        hex::decode("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f")?;
    let plain = crate::protocol::SendMessage {
        text: "离线向量 🏝️".into(),
        expected_model_revision: u64::MAX,
        position: Some(crate::protocol::send_message::Position::FirstTurn(
            crate::protocol::InitialTurn {},
        )),
    }
    .encode_to_vec();
    let mut transcript = Vec::new();
    for pairing in [false, true] {
        let psk = [91; 32];
        let ep_a = [3; 32];
        let ep_b = [4; 32];
        let mut i = Builder::new(if pairing { PAIR_PATTERN } else { AUTH_PATTERN }.parse()?)
            .local_private_key(&alice)?
            .fixed_ephemeral_key_for_testing_only(&ep_a);
        let mut r = Builder::new(if pairing { PAIR_PATTERN } else { AUTH_PATTERN }.parse()?)
            .local_private_key(&bob)?
            .fixed_ephemeral_key_for_testing_only(&ep_b);
        if pairing {
            i = i.psk(3, &psk)?;
            r = r.psk(3, &psk)?;
        } else {
            i = i.remote_public_key(&bob_public)?;
        }
        let mut i = i.build_initiator()?;
        let mut r = r.build_responder()?;
        let mut buffer = [0; 1024];
        for step in 0..if pairing { 3 } else { 2 } {
            let (sender, receiver) = if step % 2 == 0 {
                (&mut i, &mut r)
            } else {
                (&mut r, &mut i)
            };
            let n = sender.write_message(&[], &mut buffer)?;
            transcript.extend_from_slice(&buffer[..n]);
            receiver.read_message(&buffer[..n], &mut [0; 1024])?;
        }
        let mut i = Cipher::new(i)?;
        let mut r = Cipher::new(r)?;
        let encrypted = i.encrypt(&plain)?;
        ensure!(r.decrypt(&encrypted)? == plain, "vector plaintext mismatch");
        ensure!(r.decrypt(&encrypted).is_err(), "vector replay accepted");
        transcript.extend(encrypted);
    }
    Ok(hex::encode(crate::protocol::hash(
        b"IsleMind/desktop-link/offline-vector/v1",
        &transcript,
    )))
}

/// Transport-state and sequence ownership never leave Rust. A new path needs a new handshake.
pub struct Cipher {
    state: TransportState,
    pub sent: u64,
    pub received: u64,
    failed: bool,
}
impl Cipher {
    pub fn new(handshake: HandshakeState) -> Result<Self> {
        Ok(Self {
            state: handshake.into_transport_mode()?,
            sent: 0,
            received: 0,
            failed: false,
        })
    }
    pub fn encrypt(&mut self, plain: &[u8]) -> Result<Vec<u8>> {
        ensure!(
            !self.failed && plain.len() <= crate::protocol::FRAME_LIMIT,
            "closed or oversized transport"
        );
        let mut bytes = vec![0; plain.len() + 16];
        let len = self.state.write_message(plain, &mut bytes)?;
        bytes.truncate(len);
        self.sent = self.sent.checked_add(1).context("sequence exhausted")?;
        Ok(bytes)
    }
    pub fn decrypt(&mut self, encrypted: &[u8]) -> Result<Vec<u8>> {
        ensure!(
            !self.failed && encrypted.len() <= crate::protocol::FRAME_LIMIT + 16,
            "closed or oversized transport"
        );
        let mut plain = vec![0; encrypted.len()];
        let len = match self.state.read_message(encrypted, &mut plain) {
            Ok(len) => len,
            Err(error) => {
                self.failed = true;
                return Err(error.into());
            }
        };
        plain.truncate(len);
        self.received = self.received.checked_add(1).context("sequence exhausted")?;
        Ok(plain)
    }
}

#[cfg(windows)]
pub fn protect(data: &[u8]) -> Result<Vec<u8>> {
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into()?,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    unsafe {
        ensure!(
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output
            ) != 0,
            "DPAPI protect failed"
        );
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(bytes)
    }
}
#[cfg(windows)]
pub fn unprotect(data: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into()?,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    unsafe {
        ensure!(
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output
            ) != 0,
            "DPAPI unlock failed"
        );
        let bytes = Zeroizing::new(
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec(),
        );
        zeroize::Zeroize::zeroize(std::slice::from_raw_parts_mut(
            output.pbData,
            output.cbData as usize,
        ));
        LocalFree(output.pbData.cast());
        Ok(bytes)
    }
}
#[cfg(not(windows))]
pub fn protect(_: &[u8]) -> Result<Vec<u8>> {
    bail!("platform key wrapping must be supplied by the native owner")
}
#[cfg(not(windows))]
pub fn unprotect(_: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    bail!("platform key wrapping must be supplied by the native owner")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_vector_is_deterministic_and_rejects_replay() {
        assert_eq!(
            offline_conformance_digest().unwrap(),
            offline_conformance_digest().unwrap()
        );
    }
    #[test]
    fn encrypted_transport_rejects_replay_and_wrong_identity() {
        let a = Identity::generate().unwrap();
        let b = Identity::generate().unwrap();
        let mut i = a.paired(&b.public, true).unwrap();
        let mut r = b.paired(&a.public, false).unwrap();
        let mut buf = [0; 1024];
        let n = i.write_message(&[], &mut buf).unwrap();
        r.read_message(&buf[..n], &mut [0; 1024]).unwrap();
        let n = r.write_message(&[], &mut buf).unwrap();
        i.read_message(&buf[..n], &mut [0; 1024]).unwrap();
        let mut i = Cipher::new(i).unwrap();
        let mut r = Cipher::new(r).unwrap();
        let bytes = i.encrypt(b"private prompt").unwrap();
        assert!(!bytes.windows(7).any(|w| w == b"private"));
        assert_eq!(r.decrypt(&bytes).unwrap(), b"private prompt");
        assert!(r.decrypt(&bytes).is_err());
        assert!(r.decrypt(&i.encrypt(b"later").unwrap()).is_err());
        let wrong = Identity::generate().unwrap();
        let mut i = a.paired(&wrong.public, true).unwrap();
        let mut r = b.paired(&a.public, false).unwrap();
        let n = i.write_message(&[], &mut buf).unwrap();
        assert!(r.read_message(&buf[..n], &mut [0; 1024]).is_err());
    }
    #[test]
    fn pairing_matches_sas_and_authenticates_psk() {
        let a = Identity::generate().unwrap();
        let b = Identity::generate().unwrap();
        let mut i = a.pairing(&[41; 32], true).unwrap();
        let mut r = b.pairing(&[41; 32], false).unwrap();
        let mut buf = [0; 1024];
        for step in 0..3 {
            let (sender, receiver) = if step % 2 == 0 {
                (&mut i, &mut r)
            } else {
                (&mut r, &mut i)
            };
            let n = sender.write_message(&[], &mut buf).unwrap();
            receiver.read_message(&buf[..n], &mut [0; 1024]).unwrap();
        }
        assert_eq!(
            sas(i.get_handshake_hash()).unwrap(),
            sas(r.get_handshake_hash()).unwrap()
        );
        assert_eq!(i.get_remote_static().unwrap(), b.public);
        assert_eq!(sas(&[0xff; 4]).unwrap(), "94967295");
    }
    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_and_tamper() {
        let wrapped = protect(&[67; 32]).unwrap();
        assert_ne!(wrapped, [67; 32]);
        assert_eq!(&**unprotect(&wrapped).unwrap(), &[67; 32]);
        let mut bad = wrapped;
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert!(unprotect(&bad).is_err());
    }
}
