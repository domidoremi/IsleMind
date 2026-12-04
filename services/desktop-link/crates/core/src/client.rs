//! Authenticated phone transport; only the native owner may apply messages to its durable state.
use crate::{
    crypto::{Cipher, Identity},
    protocol::*,
    transport::{read_binary, websocket_config, write_binary, Channel, Connected},
};
use anyhow::{ensure, Context, Result};
use tokio::time::{timeout, Duration};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

pub struct Client {
    channel: Connected,
    pub bootstrap: BridgeSessionBootstrap,
}
impl Client {
    pub async fn connect(url: &str, identity: &Identity, bridge_key: &[u8]) -> Result<Self> {
        Self::connect_via(url, identity, bridge_key, None).await
    }
    pub async fn connect_via(
        url: &str,
        identity: &Identity,
        bridge_key: &[u8],
        ticket: Option<&str>,
    ) -> Result<Self> {
        timeout(
            Duration::from_secs(30),
            Self::handshake(url, identity, bridge_key, ticket),
        )
        .await
        .context("client handshake deadline")?
    }
    async fn handshake(
        url: &str,
        identity: &Identity,
        bridge_key: &[u8],
        ticket: Option<&str>,
    ) -> Result<Self> {
        ensure!(
            url.len() <= 2048 && (url.starts_with("ws://") || url.starts_with("wss://")),
            "websocket endpoint required"
        );
        let mut request = url.into_client_request()?;
        if let Some(ticket) = ticket {
            ensure!(ticket.len() <= 2048, "ticket bound");
            request
                .headers_mut()
                .insert("authorization", format!("Bearer {ticket}").parse()?);
        }
        let (mut ws, _) = timeout(
            Duration::from_secs(15),
            tokio_tungstenite::connect_async_with_config(request, Some(websocket_config()), true),
        )
        .await??;
        let mut handshake = identity.paired(bridge_key, true)?;
        let mut buffer = vec![0; 65535];
        let n = handshake.write_message(&[], &mut buffer)?;
        write_binary(&mut ws, buffer[..n].to_vec()).await?;
        let reply = read_binary(&mut ws).await?;
        handshake.read_message(&reply, &mut buffer)?;
        let mut channel = Channel::new(ws, Cipher::new(handshake)?, true);
        channel
            .send_hello(ProtocolHelloFrame {
                hello: Some(protocol_hello_frame::Hello::ClientHello(ClientHello {
                    client_build: "0.1.0".into(),
                    supported_versions: vec![SupportedProtocolVersion {
                        major: 1,
                        minor: 0,
                        schema_fingerprint: schema_fingerprint(),
                    }],
                })),
            })
            .await?;
        channel.receive_hello().await?;
        let protocol_envelope::Body::BridgeMessage(message) = channel.receive().await? else {
            anyhow::bail!("bootstrap direction");
        };
        let Some(bridge_message::Message::Bootstrap(bootstrap)) = message.message else {
            anyhow::bail!("authenticated bootstrap required");
        };
        ensure!(
            !bootstrap.bridge_identity_epoch.is_empty() && bootstrap.grant_snapshot.is_some(),
            "incomplete bootstrap"
        );
        Ok(Self {
            channel: channel.into_connected()?,
            bootstrap,
        })
    }
    pub async fn send(&mut self, request: ClientRequest) -> Result<()> {
        self.channel
            .send(protocol_envelope::Body::ClientRequest(request))
    }
    pub async fn receive(&mut self) -> Result<BridgeMessage> {
        let protocol_envelope::Body::BridgeMessage(message) = self.channel.receive().await? else {
            anyhow::bail!("reply direction");
        };
        Ok(message)
    }
    pub async fn close(&mut self) -> Result<()> {
        self.channel.close();
        Ok(())
    }
}
