use crate::{
    client::Client,
    crypto::Identity,
    crypto::{sas, Cipher},
    new_id,
    protocol::*,
    transport::{read_binary, websocket_config, write_binary, Channel},
    unix_ms,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::{
    net::TcpStream,
    time::{timeout, timeout_at},
};
use tokio_tungstenite::MaybeTlsStream;
use zeroize::Zeroizing;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PairingOffer {
    pub schema: String,
    pub offer_id: String,
    pub endpoint: String,
    pub psk: String,
    pub expires_at_ms: u64,
}
pub struct OfferState {
    pub psk: Zeroizing<[u8; 32]>,
    pub deadline: Instant,
    pub peer_key: Option<Vec<u8>>,
    pub sas: Option<String>,
    pub confirmed: bool,
    pub handshake_hash: Option<Vec<u8>>,
}
#[derive(Default)]
pub struct Offers(pub HashMap<String, OfferState>);
impl Offers {
    pub fn create(&mut self, endpoint: &str) -> Result<PairingOffer> {
        self.0.retain(|_, v| v.deadline > Instant::now());
        ensure!(
            self.0.len() < 4 && endpoint.len() <= 1024,
            "pairing offer quota"
        );
        let id = new_id();
        let psk = rand::random::<[u8; 32]>();
        self.0.insert(
            id.clone(),
            OfferState {
                psk: Zeroizing::new(psk),
                deadline: Instant::now() + Duration::from_secs(120),
                peer_key: None,
                sas: None,
                confirmed: false,
                handshake_hash: None,
            },
        );
        Ok(PairingOffer {
            schema: "islemind.desktop-link.pairing.v1".into(),
            offer_id: id.clone(),
            endpoint: format!("{}/pair/{id}", endpoint.trim_end_matches('/')),
            psk: hex::encode(psk),
            expires_at_ms: unix_ms() + 120000,
        })
    }
    pub fn begin(&mut self, id: &str) -> Result<Zeroizing<[u8; 32]>> {
        let offer = self.0.get(id).context("offer not found")?;
        ensure!(
            offer.deadline > Instant::now() && offer.peer_key.is_none(),
            "offer expired or in use"
        );
        Ok(Zeroizing::new(*offer.psk))
    }
    pub fn observe(&mut self, id: &str, peer: Vec<u8>, hash: Vec<u8>) -> Result<String> {
        let offer = self.0.get_mut(id).context("offer")?;
        ensure!(
            offer.deadline > Instant::now()
                && offer.peer_key.is_none()
                && peer.len() == 32
                && hash.len() == 32,
            "offer binding"
        );
        let display = sas(&hash)?;
        offer.peer_key = Some(peer);
        offer.sas = Some(display.clone());
        offer.handshake_hash = Some(hash);
        Ok(display)
    }
    pub fn confirm(&mut self, id: &str, display: &str) -> Result<()> {
        let offer = self.0.get_mut(id).context("offer")?;
        ensure!(
            offer.deadline > Instant::now() && offer.sas.as_deref() == Some(display),
            "SAS mismatch"
        );
        offer.confirmed = true;
        Ok(())
    }
}
pub struct PendingPairing {
    channel: Channel<MaybeTlsStream<TcpStream>>,
    pub bridge_key: Vec<u8>,
    pub sas: String,
    offer_id: String,
    hash: Vec<u8>,
    pub device: String,
    pub epoch: String,
    pub endpoint: String,
    deadline: Instant,
}
impl PendingPairing {
    pub async fn begin(
        encoded: &str,
        identity: &Identity,
        device: String,
        epoch: String,
    ) -> Result<Self> {
        ensure!(encoded.len() <= 4096, "QR bound");
        let offer: PairingOffer = serde_json::from_str(encoded)?;
        let now = Instant::now();
        let now_ms = unix_ms();
        ensure!(
            offer.schema == "islemind.desktop-link.pairing.v1"
                && offer.expires_at_ms > now_ms
                && offer.expires_at_ms <= now_ms + 120000
                && offer.offer_id.len() == 32,
            "expired or unsupported offer"
        );
        let offer_deadline = now + Duration::from_millis(offer.expires_at_ms - now_ms);
        timeout_at(
            (now + Duration::from_secs(30)).min(offer_deadline).into(),
            Self::begin_offer(offer, identity, device, epoch, offer_deadline),
        )
        .await?
    }
    async fn begin_offer(
        offer: PairingOffer,
        identity: &Identity,
        device: String,
        epoch: String,
        offer_deadline: Instant,
    ) -> Result<Self> {
        let psk: Zeroizing<[u8; 32]> = Zeroizing::new(
            hex::decode(&offer.psk)?
                .try_into()
                .map_err(|_| anyhow::anyhow!("PSK length"))?,
        );
        let (mut ws, _) = timeout(
            Duration::from_secs(15),
            tokio_tungstenite::connect_async_with_config(
                &offer.endpoint,
                Some(websocket_config()),
                true,
            ),
        )
        .await??;
        let mut hs = identity.pairing(&psk, true)?;
        let mut buffer = vec![0; 65535];
        let n = hs.write_message(&[], &mut buffer)?;
        write_binary(&mut ws, buffer[..n].to_vec()).await?;
        let reply = read_binary(&mut ws).await?;
        hs.read_message(&reply, &mut buffer)?;
        let n = hs.write_message(&[], &mut buffer)?;
        write_binary(&mut ws, buffer[..n].to_vec()).await?;
        let hash = hs.get_handshake_hash().to_vec();
        let bridge_key = hs.get_remote_static().context("bridge key")?.to_vec();
        let display = sas(&hash)?;
        let mut channel = Channel::new(ws, Cipher::new(hs).context("PAIR_TRANSPORT")?, true);
        channel
            .send_hello(client_hello())
            .await
            .context("PAIR_HELLO_SEND")?;
        channel
            .receive_hello()
            .await
            .context("PAIR_HELLO_RECEIVE")?;
        let endpoint = offer
            .endpoint
            .strip_suffix(&format!("/pair/{}", offer.offer_id))
            .context("PAIR_ENDPOINT")?
            .to_owned();
        ensure!(
            offer_deadline > Instant::now(),
            "pairing offer expired during handshake"
        );
        Ok(Self {
            channel,
            bridge_key,
            sas: display,
            offer_id: offer.offer_id,
            hash,
            device,
            epoch,
            endpoint,
            deadline: offer_deadline,
        })
    }
    pub(crate) fn deadline(&self) -> Instant {
        self.deadline
    }
    pub async fn confirm(mut self, identity: &Identity, display: &str) -> Result<Client> {
        ensure!(
            display == self.sas && self.deadline > Instant::now(),
            "phone SAS confirmation required"
        );
        let nonce = rand::random::<[u8; 16]>().to_vec();
        self.channel
            .send(protocol_envelope::Body::ClientRequest(ClientRequest {
                request: Some(client_request::Request::FinalizePairing(FinalizePairing {
                    offer_id: self.offer_id,
                    client_device_id: self.device.clone(),
                    pairing_epoch: self.epoch.clone(),
                    client_static_public_key: identity.public.clone(),
                    handshake_hash: self.hash,
                    request_nonce: nonce.clone(),
                })),
            }))
            .await?;
        let reply = self.channel.receive_until(self.deadline.into()).await?;
        let protocol_envelope::Body::BridgeMessage(BridgeMessage {
            message: Some(bridge_message::Message::PairingFinalized(v)),
        }) = reply
        else {
            anyhow::bail!("pairing receipt required");
        };
        ensure!(
            v.client_device_id == self.device
                && v.pairing_epoch == self.epoch
                && v.request_nonce == nonce,
            "pairing receipt binding"
        );
        self.channel.ws.close(None).await?;
        Client::connect(&self.endpoint, identity, &self.bridge_key).await
    }
}
pub fn client_hello() -> ProtocolHelloFrame {
    ProtocolHelloFrame {
        hello: Some(protocol_hello_frame::Hello::ClientHello(ClientHello {
            client_build: "0.1.0".into(),
            supported_versions: vec![SupportedProtocolVersion {
                major: 1,
                minor: 0,
                schema_fingerprint: schema_fingerprint(),
            }],
        })),
    }
}

#[cfg(test)]
mod deadline_tests {
    use super::*;
    use snow::HandshakeState;
    use tokio::{net::TcpListener, sync::oneshot};

    async fn accept_channel(
        listener: &TcpListener,
        mut handshake: HandshakeState,
        pairing: bool,
    ) -> Result<Channel<TcpStream>> {
        let (socket, _) = listener.accept().await?;
        let mut ws = tokio_tungstenite::accept_async(socket).await?;
        let mut buffer = vec![0; 65535];
        handshake.read_message(&read_binary(&mut ws).await?, &mut buffer)?;
        let n = handshake.write_message(&[], &mut buffer)?;
        write_binary(&mut ws, buffer[..n].to_vec()).await?;
        if pairing {
            handshake.read_message(&read_binary(&mut ws).await?, &mut buffer)?;
        }
        let mut channel = Channel::new(ws, Cipher::new(handshake)?, false);
        channel.receive_hello().await?;
        channel
            .send_hello(ProtocolHelloFrame {
                hello: Some(protocol_hello_frame::Hello::ServerHello(ServerHello {
                    selected_version: Some(SupportedProtocolVersion {
                        major: 1,
                        minor: 0,
                        schema_fingerprint: schema_fingerprint(),
                    }),
                    bridge_build: "pairing-deadline-test".into(),
                })),
            })
            .await?;
        Ok(channel)
    }

    #[tokio::test]
    async fn phone_confirmation_after_110_seconds_retains_the_offer_deadline() -> Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let offer = Offers::default().create(&format!("ws://{}", listener.local_addr()?))?;
        let psk: [u8; 32] = hex::decode(&offer.psk)?.try_into().unwrap();
        let offer_deadline = Instant::now() + Duration::from_secs(120);
        let phone = Identity::generate()?;
        let bridge = Identity::generate()?;
        let (peer_ready, observe_ready) = oneshot::channel();
        let (request_seen, observed_request) = oneshot::channel();
        let (release_receipt, receipt_released) = oneshot::channel();

        let confirming = async {
            let pending = PendingPairing::begin_offer(
                offer,
                &phone,
                "phone".into(),
                "epoch".into(),
                offer_deadline,
            )
            .await?;
            assert_eq!(pending.deadline(), offer_deadline);
            let display = pending.sas.clone();
            observe_ready.await?;
            // Complete socket setup before pausing. Resume after advancing so
            // real loopback I/O cannot cause the paused clock to auto-advance.
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(111)).await;
            tokio::time::resume();
            let confirmation = pending.confirm(&phone, &display);
            tokio::pin!(confirmation);
            tokio::select! {
                result = &mut confirmation => {
                    result.map(|_| ()).context("phone confirmation failed before the valid offer receipt")?;
                    anyhow::bail!("phone confirmation completed before its withheld receipt");
                }
                observed = observed_request => observed?,
            }
            // The authenticated receipt was deliberately withheld while the
            // phone waited beyond the former 110-second deadline.
            release_receipt
                .send(())
                .map_err(|_| anyhow::anyhow!("receipt peer closed"))?;
            let client = confirmation.await?;
            assert_eq!(client.bootstrap.bridge_identity_epoch, "bridge");
            Ok::<_, anyhow::Error>(())
        };
        let serving = async {
            let mut channel = accept_channel(&listener, bridge.pairing(&psk, false)?, true).await?;
            peer_ready
                .send(())
                .map_err(|_| anyhow::anyhow!("phone closed before hello"))?;
            let protocol_envelope::Body::ClientRequest(ClientRequest {
                request: Some(client_request::Request::FinalizePairing(finalize)),
            }) = channel.receive_until(offer_deadline.into()).await?
            else {
                anyhow::bail!("pairing finalization required");
            };
            request_seen
                .send(())
                .map_err(|_| anyhow::anyhow!("phone closed"))?;
            receipt_released.await?;
            channel
                .send(protocol_envelope::Body::BridgeMessage(BridgeMessage {
                    message: Some(bridge_message::Message::PairingFinalized(
                        PairingFinalized {
                            request_nonce: finalize.request_nonce,
                            client_device_id: finalize.client_device_id,
                            pairing_epoch: finalize.pairing_epoch,
                            ..Default::default()
                        },
                    )),
                }))
                .await?;
            // Keep the pairing socket alive through the client's explicit
            // close and the following authenticated reconnect.
            let mut authenticated =
                accept_channel(&listener, bridge.accept_paired()?, false).await?;
            authenticated
                .send(protocol_envelope::Body::BridgeMessage(BridgeMessage {
                    message: Some(bridge_message::Message::Bootstrap(BridgeSessionBootstrap {
                        bridge_identity_epoch: "bridge".into(),
                        grant_snapshot: Some(Default::default()),
                        ..Default::default()
                    })),
                }))
                .await?;
            Ok::<_, anyhow::Error>(())
        };
        tokio::try_join!(confirming, serving)?;
        Ok(())
    }
}
