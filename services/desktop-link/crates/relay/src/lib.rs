//! Blind, bounded, online-only routing. Tickets do not grant Agent permissions.
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{oneshot, Semaphore},
    time::{timeout, Duration, Instant},
};
use tokio_tungstenite::{
    tungstenite::{
        handshake::server::{Callback, ErrorResponse, Request, Response},
        Message,
    },
    WebSocketStream,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RouteTicket {
    pub account: String,
    pub route: String,
    pub device: String,
    pub pairing_epoch: String,
    pub side: String,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
    pub nonce: String,
}
pub struct TicketVerifier {
    key: VerifyingKey,
    consumed: HashMap<String, u64>,
}
impl TicketVerifier {
    pub fn new(key: [u8; 32]) -> Result<Self> {
        Ok(Self {
            key: VerifyingKey::from_bytes(&key)?,
            consumed: HashMap::new(),
        })
    }
    pub fn consume(&mut self, token: &str, now: u64) -> Result<RouteTicket> {
        self.consumed.retain(|_, expires| *expires > now);
        ensure!(
            token.len() <= 2048 && self.consumed.len() < 16384,
            "ticket capacity"
        );
        let (body, sig) = token
            .split_once('.')
            .ok_or_else(|| anyhow::anyhow!("ticket encoding"))?;
        let bytes = URL_SAFE_NO_PAD.decode(body)?;
        let sig: [u8; 64] = URL_SAFE_NO_PAD
            .decode(sig)?
            .try_into()
            .map_err(|_| anyhow::anyhow!("signature size"))?;
        self.key.verify(&bytes, &Signature::from_bytes(&sig))?;
        let t: RouteTicket = serde_json::from_slice(&bytes)?;
        ensure!(
            t.issued_at_ms <= now
                && now < t.expires_at_ms
                && t.expires_at_ms - t.issued_at_ms <= 300000,
            "ticket expired"
        );
        ensure!(
            matches!(t.side.as_str(), "phone" | "bridge")
                && t.route.len() == 32
                && t.nonce.len() == 32
                && !t.device.is_empty()
                && !t.account.is_empty()
                && !t.pairing_epoch.is_empty()
                && t.device.len() <= 128
                && t.account.len() <= 128
                && t.pairing_epoch.len() <= 128,
            "ticket binding"
        );
        hex::decode(&t.route)?;
        hex::decode(&t.nonce)?;
        ensure!(
            !self.consumed.contains_key(&t.nonce),
            "ticket already consumed"
        );
        self.consumed.insert(t.nonce.clone(), t.expires_at_ms);
        Ok(t)
    }
}
type Socket = WebSocketStream<TcpStream>;
struct Waiting {
    ticket: RouteTicket,
    socket: Socket,
    deadline: Instant,
    ready: oneshot::Sender<oneshot::Receiver<()>>,
}
pub struct Relay {
    verifier: Mutex<TicketVerifier>,
    waiting: Mutex<HashMap<String, Waiting>>,
    capacity: Arc<Semaphore>,
    accounts: Mutex<HashMap<String, usize>>,
}
struct AccountGuard {
    relay: Arc<Relay>,
    account: String,
}
struct TicketHandshake<'a> {
    relay: &'a Relay,
    ticket: &'a mut Option<RouteTicket>,
}
impl Callback for TicketHandshake<'_> {
    fn on_request(
        self,
        request: &Request,
        response: Response,
    ) -> std::result::Result<Response, ErrorResponse> {
        let result = (|| {
            let token = request
                .headers()
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer "))
                .ok_or_else(|| anyhow::anyhow!("ticket required"))?;
            self.relay
                .verifier
                .lock()
                .unwrap()
                .consume(token, desktop_link_core::unix_ms())
        })();
        match result {
            Ok(ticket) => {
                *self.ticket = Some(ticket);
                Ok(response)
            }
            Err(_) => {
                let mut response = ErrorResponse::new(Some("Route unavailable".into()));
                *response.status_mut() =
                    tokio_tungstenite::tungstenite::http::StatusCode::UNAUTHORIZED;
                Err(response)
            }
        }
    }
}
impl Drop for AccountGuard {
    fn drop(&mut self) {
        let mut counts = self.relay.accounts.lock().unwrap();
        if let Some(c) = counts.get_mut(&self.account) {
            *c -= 1;
            if *c == 0 {
                counts.remove(&self.account);
            }
        }
    }
}
impl Relay {
    pub fn new(key: [u8; 32]) -> Result<Arc<Self>> {
        Ok(Arc::new(Self {
            verifier: Mutex::new(TicketVerifier::new(key)?),
            waiting: Mutex::new(HashMap::new()),
            capacity: Arc::new(Semaphore::new(64)),
            accounts: Mutex::new(HashMap::new()),
        }))
    }
    pub async fn serve(self: Arc<Self>, listener: TcpListener) -> Result<()> {
        loop {
            let (socket, _) = listener.accept().await?;
            let Ok(permit) = self.capacity.clone().try_acquire_owned() else {
                drop(socket);
                continue;
            };
            let relay = self.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let _ = relay.accept(socket).await;
            });
        }
    }
    async fn accept(self: Arc<Self>, socket: TcpStream) -> Result<()> {
        let mut ticket = None;
        let websocket = timeout(
            Duration::from_secs(5),
            tokio_tungstenite::accept_hdr_async_with_config(
                socket,
                TicketHandshake {
                    relay: &self,
                    ticket: &mut ticket,
                },
                Some(desktop_link_core::transport::websocket_config()),
            ),
        )
        .await??;
        let ticket = ticket.ok_or_else(|| anyhow::anyhow!("ticket required"))?;
        {
            let mut counts = self.accounts.lock().unwrap();
            let count = counts.entry(ticket.account.clone()).or_default();
            ensure!(*count < 8, "account connection quota");
            *count += 1;
        }
        let _account = AccountGuard {
            relay: self.clone(),
            account: ticket.account.clone(),
        };
        let key = format!(
            "{}:{}:{}",
            ticket.account, ticket.route, ticket.pairing_epoch
        );
        let (tx, rx) = oneshot::channel();
        let mut websocket = Some(websocket);
        let other = {
            let mut routes = self.waiting.lock().unwrap();
            routes.retain(|_, v| v.deadline > Instant::now() && !v.ready.is_closed());
            if let Some(other) = routes.remove(&key) {
                Some(other)
            } else {
                ensure!(routes.len() < 32, "route quota");
                routes.insert(
                    key.clone(),
                    Waiting {
                        ticket: ticket.clone(),
                        socket: websocket.take().unwrap(),
                        deadline: Instant::now() + Duration::from_secs(10),
                        ready: tx,
                    },
                );
                None
            }
        };
        if let Some(other) = other {
            ensure!(
                other.ticket.side != ticket.side && other.ticket.device != ticket.device,
                "route side or device mismatch"
            );
            let (done, finished) = oneshot::channel();
            let _ = other.ready.send(finished);
            let result = forward(other.socket, websocket.unwrap()).await;
            drop(done);
            result
        } else {
            // No body queue or stored payload exists while the opposite endpoint is offline.
            match timeout(Duration::from_secs(10), rx).await {
                Ok(Ok(done)) => {
                    let _ = done.await;
                }
                _ => {
                    let mut routes = self.waiting.lock().unwrap();
                    if routes
                        .get(&key)
                        .is_some_and(|v| v.ticket.nonce == ticket.nonce)
                    {
                        routes.remove(&key);
                    }
                }
            }
            Ok(())
        }
    }
}
async fn forward(a: Socket, b: Socket) -> Result<()> {
    let (mut aw, mut ar) = a.split();
    let (mut bw, mut br) = b.split();
    let ab = async {
        let mut window = Instant::now();
        let mut bytes = 0usize;
        loop {
            let message = timeout(Duration::from_secs(60), ar.next())
                .await?
                .ok_or_else(|| anyhow::anyhow!("closed"))??;
            let len = message.len();
            ensure!(
                matches!(
                    message,
                    Message::Binary(_) | Message::Ping(_) | Message::Pong(_) | Message::Close(_)
                ),
                "binary frames only"
            );
            if window.elapsed() >= Duration::from_secs(1) {
                window = Instant::now();
                bytes = 0;
            }
            bytes += len;
            ensure!(bytes <= 4 * 1024 * 1024, "relay rate limit");
            let close = message.is_close();
            timeout(Duration::from_secs(5), bw.send(message)).await??;
            if close {
                break;
            }
        }
        Ok::<(), anyhow::Error>(())
    };
    let ba = async {
        let mut window = Instant::now();
        let mut bytes = 0usize;
        loop {
            let message = timeout(Duration::from_secs(60), br.next())
                .await?
                .ok_or_else(|| anyhow::anyhow!("closed"))??;
            let len = message.len();
            ensure!(
                matches!(
                    message,
                    Message::Binary(_) | Message::Ping(_) | Message::Pong(_) | Message::Close(_)
                ),
                "binary frames only"
            );
            if window.elapsed() >= Duration::from_secs(1) {
                window = Instant::now();
                bytes = 0;
            }
            bytes += len;
            ensure!(bytes <= 4 * 1024 * 1024, "relay rate limit");
            let close = message.is_close();
            timeout(Duration::from_secs(5), aw.send(message)).await??;
            if close {
                break;
            }
        }
        Ok::<(), anyhow::Error>(())
    };
    tokio::select! {r=ab=>r,r=ba=>r}
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    fn token(key: &SigningKey, t: &RouteTicket) -> String {
        let bytes = serde_json::to_vec(t).unwrap();
        format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(&bytes),
            URL_SAFE_NO_PAD.encode(key.sign(&bytes).to_bytes())
        )
    }
    fn ticket(side: &str) -> RouteTicket {
        RouteTicket {
            account: "offline-account".into(),
            route: "11".repeat(16),
            device: side.into(),
            pairing_epoch: "epoch".into(),
            side: side.into(),
            issued_at_ms: 1000,
            expires_at_ms: 2000,
            nonce: hex::encode(rand::random::<[u8; 16]>()),
        }
    }
    #[test]
    fn signed_tickets_are_single_use_expiring_and_side_bound() {
        let key = SigningKey::from_bytes(&[4; 32]);
        let mut v = TicketVerifier::new(key.verifying_key().to_bytes()).unwrap();
        let t = ticket("phone");
        let token = token(&key, &t);
        v.consume(&token, 1500).unwrap();
        assert!(v.consume(&token, 1500).is_err());
        assert!(v.consume(&token, 2000).is_err());
        let mut invalid = ticket("other");
        assert!(v
            .consume(&super::tests::token(&key, &invalid), 1500)
            .is_err());
        invalid.side = "phone".into();
        assert!(v
            .consume(
                &super::tests::token(&SigningKey::from_bytes(&[5; 32]), &invalid),
                1500
            )
            .is_err());
    }
    #[tokio::test]
    async fn relay_routes_online_binary_frames_and_rejects_reused_ticket() {
        let key = SigningKey::from_bytes(&[4; 32]);
        let relay = Relay::new(key.verifying_key().to_bytes()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(relay.serve(listener));
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let now = desktop_link_core::unix_ms();
        let mut t = ticket("phone");
        t.issued_at_ms = now;
        t.expires_at_ms = now + 10000;
        let phone_token = token(&key, &t);
        let mut request = url.clone().into_client_request().unwrap();
        request.headers_mut().insert(
            "authorization",
            format!("Bearer {phone_token}").parse().unwrap(),
        );
        let (mut phone, _) = tokio_tungstenite::connect_async(request.clone())
            .await
            .unwrap();
        assert!(tokio_tungstenite::connect_async(request).await.is_err());
        t.side = "bridge".into();
        t.device = "bridge".into();
        t.nonce = hex::encode(rand::random::<[u8; 16]>());
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert(
            "authorization",
            format!("Bearer {}", token(&key, &t)).parse().unwrap(),
        );
        let (mut bridge, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        phone
            .send(Message::Binary(vec![1, 2, 3, 4].into()))
            .await
            .unwrap();
        assert_eq!(
            timeout(Duration::from_secs(2), bridge.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_data()
                .as_ref(),
            [1, 2, 3, 4]
        );
        server.abort();
    }

    async fn connect_ticket(
        url: &str,
        key: &SigningKey,
        mut t: RouteTicket,
    ) -> WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let now = desktop_link_core::unix_ms();
        t.issued_at_ms = now;
        t.expires_at_ms = now + 20000;
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert(
            "authorization",
            format!("Bearer {}", token(key, &t)).parse().unwrap(),
        );
        tokio_tungstenite::connect_async(request).await.unwrap().0
    }

    #[tokio::test]
    async fn same_side_pairing_and_excess_account_connections_cannot_forward() {
        let key = SigningKey::from_bytes(&[6; 32]);
        let relay = Relay::new(key.verifying_key().to_bytes()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(relay.clone().serve(listener));
        let mut a = connect_ticket(&url, &key, ticket("phone")).await;
        let mut other = ticket("phone");
        other.device = "different-phone".into();
        let mut b = connect_ticket(&url, &key, other).await;
        let outcome = timeout(Duration::from_secs(2), b.next()).await.unwrap();
        assert!(!matches!(outcome, Some(Ok(Message::Binary(_)))));
        let _ = a.close(None).await;
        timeout(Duration::from_secs(2), async {
            while !relay.accounts.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let mut held = vec![];
        for _ in 0..8 {
            let mut t = ticket("phone");
            t.route = desktop_link_core::new_id();
            held.push(connect_ticket(&url, &key, t).await);
        }
        let mut t = ticket("phone");
        t.route = desktop_link_core::new_id();
        let mut excess = connect_ticket(&url, &key, t).await;
        assert!(!matches!(
            timeout(Duration::from_secs(2), excess.next())
                .await
                .unwrap(),
            Some(Ok(Message::Binary(_)))
        ));
        assert!(relay
            .accounts
            .lock()
            .unwrap()
            .values()
            .all(|count| *count <= 8));
        assert!(relay.waiting.lock().unwrap().len() <= 8);
        server.abort();
    }

    #[tokio::test]
    async fn rate_limit_closes_a_binary_flood_without_an_offline_queue() {
        let key = SigningKey::from_bytes(&[7; 32]);
        let relay = Relay::new(key.verifying_key().to_bytes()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(relay.clone().serve(listener));
        let mut phone = connect_ticket(&url, &key, ticket("phone")).await;
        let mut bridge = connect_ticket(&url, &key, ticket("bridge")).await;
        let writer = tokio::spawn(async move {
            for _ in 0..96 {
                if phone
                    .send(Message::Binary(vec![8; 60000].into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            phone
        });
        let read = async {
            let mut total = 0;
            while let Some(Ok(message)) = bridge.next().await {
                if message.is_close() {
                    break;
                }
                total += message.len();
            }
            total
        };
        let total = timeout(Duration::from_secs(5), read).await.unwrap();
        assert!(total <= 4 * 1024 * 1024 && total > 0);
        drop(writer.await.unwrap());
        assert!(relay.waiting.lock().unwrap().is_empty());
        server.abort();
    }
}
