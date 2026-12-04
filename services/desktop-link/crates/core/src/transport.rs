use crate::{crypto::Cipher, protocol::*};
use anyhow::{ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use prost::Message;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::{timeout, timeout_at, Duration, Instant},
};
use tokio_tungstenite::{
    tungstenite::{protocol::WebSocketConfig, Message as WsMessage},
    WebSocketStream,
};

pub fn websocket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(FRAME_LIMIT + 16))
        .max_frame_size(Some(FRAME_LIMIT + 16))
        .max_write_buffer_size(256 * 1024)
        .write_buffer_size(0)
}
pub async fn read_binary<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Result<Vec<u8>> {
    read_binary_until(ws, Instant::now() + Duration::from_secs(30)).await
}
async fn read_binary_until<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
    deadline: Instant,
) -> Result<Vec<u8>> {
    // Control frames and their writes share one budget with the binary frame.
    timeout_at(deadline, async {
        loop {
            let message = ws.next().await.context("transport closed")??;
            match message {
                WsMessage::Binary(bytes) => {
                    ensure!(bytes.len() <= FRAME_LIMIT + 16, "websocket frame limit");
                    return Ok(bytes.to_vec());
                }
                WsMessage::Ping(value) => ws.send(WsMessage::Pong(value)).await?,
                WsMessage::Pong(_) => {}
                _ => anyhow::bail!("unexpected websocket message"),
            }
        }
    })
    .await
    .context("binary frame deadline")?
}
pub async fn write_binary<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
    value: Vec<u8>,
) -> Result<()> {
    ensure!(value.len() <= FRAME_LIMIT + 16, "websocket frame limit");
    timeout(
        Duration::from_secs(5),
        ws.send(WsMessage::Binary(value.into())),
    )
    .await??;
    Ok(())
}

pub struct Channel<S> {
    pub ws: WebSocketStream<S>,
    cipher: Cipher,
    client: bool,
    send_sequence: u64,
    receive_sequence: u64,
}
impl<S: AsyncRead + AsyncWrite + Unpin> Channel<S> {
    pub fn new(ws: WebSocketStream<S>, cipher: Cipher, client: bool) -> Self {
        Self {
            ws,
            cipher,
            client,
            send_sequence: 0,
            receive_sequence: 0,
        }
    }
    pub async fn send_hello(&mut self, hello: ProtocolHelloFrame) -> Result<()> {
        ensure!(self.send_sequence == 0, "hello already sent");
        let frame = TransportFrame {
            frame: Some(transport_frame::Frame::Hello(hello)),
        };
        let encrypted = self.cipher.encrypt(&frame.encode_to_vec())?;
        write_binary(&mut self.ws, encrypted).await?;
        self.send_sequence = 1;
        Ok(())
    }
    pub async fn receive_hello(&mut self) -> Result<ProtocolHelloFrame> {
        ensure!(self.receive_sequence == 0, "hello already received");
        let encrypted = read_binary(&mut self.ws).await?;
        let bytes = self.cipher.decrypt(&encrypted)?;
        let frame: TransportFrame = decode_strict(&bytes, "TransportFrame", FRAME_LIMIT)?;
        let Some(transport_frame::Frame::Hello(hello)) = frame.frame else {
            anyhow::bail!("expected hello");
        };
        match (&hello.hello, self.client) {
            (Some(protocol_hello_frame::Hello::ClientHello(v)), false) => ensure!(
                v.supported_versions.iter().any(|v| v.major == 1
                    && v.minor == 0
                    && v.schema_fingerprint == schema_fingerprint()),
                "protocol mismatch"
            ),
            (Some(protocol_hello_frame::Hello::ServerHello(v)), true) => ensure!(
                v.selected_version.as_ref().is_some_and(|v| v.major == 1
                    && v.minor == 0
                    && v.schema_fingerprint == schema_fingerprint()),
                "protocol mismatch"
            ),
            _ => anyhow::bail!("hello direction"),
        }
        self.receive_sequence = 1;
        Ok(hello)
    }
    pub async fn send(&mut self, body: protocol_envelope::Body) -> Result<()> {
        ensure!(
            self.send_sequence > 0 && self.receive_sequence > 0,
            "hello required"
        );
        ensure!(
            matches!(
                (&body, self.client),
                (protocol_envelope::Body::ClientRequest(_), true)
                    | (protocol_envelope::Body::BridgeMessage(_), false)
            ),
            "frame direction"
        );
        let frame = TransportFrame {
            frame: Some(transport_frame::Frame::Control(Box::new(
                ProtocolEnvelope {
                    protocol_major: 1,
                    protocol_minor: 0,
                    envelope_sequence: self.send_sequence,
                    body: Some(body),
                },
            ))),
        };
        let encrypted = self.cipher.encrypt(&frame.encode_to_vec())?;
        write_binary(&mut self.ws, encrypted).await?;
        self.send_sequence = self
            .send_sequence
            .checked_add(1)
            .context("sequence exhausted")?;
        Ok(())
    }
    pub async fn receive(&mut self) -> Result<protocol_envelope::Body> {
        self.receive_until(Instant::now() + Duration::from_secs(30))
            .await
    }
    /// Pairing confirmation uses the absolute offer deadline instead of the
    /// ordinary frame budget so a human can inspect the SAS on both devices.
    pub async fn receive_until(&mut self, deadline: Instant) -> Result<protocol_envelope::Body> {
        ensure!(
            self.receive_sequence > 0 && self.send_sequence > 0,
            "hello required"
        );
        let encrypted = read_binary_until(&mut self.ws, deadline).await?;
        let frame: TransportFrame = decode_strict(
            &self.cipher.decrypt(&encrypted)?,
            "TransportFrame",
            FRAME_LIMIT,
        )?;
        let Some(transport_frame::Frame::Control(control)) = frame.frame else {
            anyhow::bail!("expected control");
        };
        ensure!(
            control.protocol_major == 1
                && control.protocol_minor == 0
                && control.envelope_sequence == self.receive_sequence,
            "protocol or sequence mismatch"
        );
        let body = control.body.context("missing body")?;
        ensure!(
            matches!(
                (&body, self.client),
                (protocol_envelope::Body::BridgeMessage(_), true)
                    | (protocol_envelope::Body::ClientRequest(_), false)
            ),
            "frame direction"
        );
        self.receive_sequence = self
            .receive_sequence
            .checked_add(1)
            .context("sequence exhausted")?;
        Ok(body)
    }
}

/// One socket reader and one bounded priority writer. A stalled text consumer
/// cannot prevent the reader from observing stop/approval traffic.
pub struct Connected {
    priority: tokio::sync::mpsc::Sender<protocol_envelope::Body>,
    normal: tokio::sync::mpsc::Sender<protocol_envelope::Body>,
    incoming: tokio::sync::mpsc::Receiver<protocol_envelope::Body>,
    shutdown: tokio::sync::watch::Sender<bool>,
}
impl Connected {
    pub fn send(&self, body: protocol_envelope::Body) -> Result<()> {
        let urgent = match &body {
            protocol_envelope::Body::ClientRequest(v) => matches!(
                v.request,
                Some(client_request::Request::SubmitCommand(
                    SubmitRemoteCommand {
                        command: Some(RemoteCommand {
                            body: Some(remote_command::Body::InterruptTurn(_)),
                            ..
                        }),
                        ..
                    }
                ))
            ),
            protocol_envelope::Body::BridgeMessage(v) => {
                !matches!(v.message, Some(bridge_message::Message::RuntimeEvents(_)))
            }
        };
        if urgent {
            self.priority.try_send(body)?;
        } else {
            self.normal.try_send(body)?;
        }
        Ok(())
    }
    pub async fn receive(&mut self) -> Result<protocol_envelope::Body> {
        self.incoming
            .recv()
            .await
            .context("transport closed; resynchronize durable state")
    }
    pub fn close(&self) {
        let _ = self.shutdown.send(true);
    }
}
impl Drop for Connected {
    fn drop(&mut self) {
        self.close();
    }
}
impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> Channel<S> {
    pub fn into_connected(self) -> Result<Connected> {
        ensure!(
            self.send_sequence > 0 && self.receive_sequence > 0,
            "hello required"
        );
        let (mut write, mut read) = self.ws.split();
        let cipher = std::sync::Arc::new(std::sync::Mutex::new(self.cipher));
        let (priority, mut urgent) = tokio::sync::mpsc::channel(8);
        let (normal, mut output) = tokio::sync::mpsc::channel(32);
        let (incoming_tx, incoming) = tokio::sync::mpsc::channel(64);
        let (control_tx, mut controls) = tokio::sync::mpsc::channel(4);
        let (shutdown, mut reader_close) = tokio::sync::watch::channel(false);
        let mut writer_close = shutdown.subscribe();
        let reader_shutdown = shutdown.clone();
        let reader_cipher = cipher.clone();
        let client = self.client;
        let mut receive_sequence = self.receive_sequence;
        tokio::spawn(async move {
            let result:Result<()>=async{loop{
                let message=tokio::select!{_=reader_close.changed()=>break,v=timeout(Duration::from_secs(45),read.next())=>v?.context("socket closed")??};
                let encrypted=match message{WsMessage::Binary(v)=>v,WsMessage::Ping(v)=>{control_tx.try_send(WsMessage::Pong(v))?;continue;},WsMessage::Pong(_)=>continue,_=>anyhow::bail!("binary frames required")};
                ensure!(encrypted.len()<=FRAME_LIMIT+16,"frame bound");
                let plain=reader_cipher.lock().unwrap().decrypt(&encrypted)?;let frame:TransportFrame=decode_strict(&plain,"TransportFrame",FRAME_LIMIT)?;
                let Some(transport_frame::Frame::Control(e))=frame.frame else{anyhow::bail!("control frame required");};
                ensure!(e.protocol_major==1 && e.protocol_minor==0 && e.envelope_sequence==receive_sequence,"sequence mismatch");
                let body=e.body.context("body")?;ensure!(matches!((&body,client),(protocol_envelope::Body::BridgeMessage(_),true)|(protocol_envelope::Body::ClientRequest(_),false)),"frame direction");
                receive_sequence=receive_sequence.checked_add(1).context("sequence exhausted")?;
                // Text streaming has no authority. A gap closes the connection and requires a snapshot.
                incoming_tx.try_send(body)?;
            }Ok(())}.await;
            #[cfg(debug_assertions)]
            if let Err(error) = &result {
                eprintln!("desktop-link transport reader: {error}");
            }
            let _ = result;
            let _ = reader_shutdown.send(true);
        });
        let writer_shutdown = shutdown.clone();
        let mut sequence = self.send_sequence;
        tokio::spawn(async move {
            let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
            heartbeat.tick().await;
            let result:Result<()>=async{loop{
                let message=tokio::select!{biased;
                    _=writer_close.changed()=>break,
                    v=controls.recv()=>{let Some(v)=v else{break;};v}
                    v=urgent.recv()=>{let Some(v)=v else{break;};encode_body(&cipher,client,&mut sequence,v)?}
                    v=output.recv()=>{let Some(v)=v else{break;};encode_body(&cipher,client,&mut sequence,v)?}
                    _=heartbeat.tick()=>WsMessage::Ping(vec![0x49,0x4d].into()),
                };
                timeout(Duration::from_secs(1),write.send(message)).await??;
            }Ok(())}.await;
            #[cfg(debug_assertions)]
            if let Err(error) = &result {
                eprintln!("desktop-link transport writer: {error}");
            }
            let _ = result;
            let _ = writer_shutdown.send(true);
            let _ = timeout(Duration::from_millis(250), write.close()).await;
        });
        Ok(Connected {
            priority,
            normal,
            incoming,
            shutdown,
        })
    }
}
fn encode_body(
    cipher: &std::sync::Mutex<Cipher>,
    client: bool,
    sequence: &mut u64,
    body: protocol_envelope::Body,
) -> Result<WsMessage> {
    ensure!(
        matches!(
            (&body, client),
            (protocol_envelope::Body::ClientRequest(_), true)
                | (protocol_envelope::Body::BridgeMessage(_), false)
        ),
        "frame direction"
    );
    let frame = TransportFrame {
        frame: Some(transport_frame::Frame::Control(Box::new(
            ProtocolEnvelope {
                protocol_major: 1,
                protocol_minor: 0,
                envelope_sequence: *sequence,
                body: Some(body),
            },
        ))),
    };
    let encrypted = cipher.lock().unwrap().encrypt(&frame.encode_to_vec())?;
    *sequence = sequence.checked_add(1).context("sequence exhausted")?;
    Ok(WsMessage::Binary(encrypted.into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::Identity;
    use tokio::io::{duplex, DuplexStream};
    use tokio_tungstenite::tungstenite::protocol::Role;

    #[tokio::test(start_paused = true)]
    async fn websocket_control_frames_cannot_renew_the_binary_deadline() {
        let (a, b) = duplex(1024);
        let mut sender =
            WebSocketStream::from_raw_socket(a, Role::Client, Some(websocket_config())).await;
        let mut receiver =
            WebSocketStream::from_raw_socket(b, Role::Server, Some(websocket_config())).await;
        let received = tokio::spawn(async move { read_binary(&mut receiver).await });
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(29)).await;
        sender.send(WsMessage::Pong(vec![1].into())).await.unwrap();
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(2)).await;
        let error = timeout(Duration::from_secs(1), received)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(error.to_string().contains("binary frame deadline"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_blocked_pong_write_is_also_bounded_by_the_read_deadline() {
        let (a, b) = duplex(1);
        let mut sender =
            WebSocketStream::from_raw_socket(a, Role::Client, Some(websocket_config())).await;
        let mut receiver =
            WebSocketStream::from_raw_socket(b, Role::Server, Some(websocket_config())).await;
        let received = tokio::spawn(async move { read_binary(&mut receiver).await });
        sender
            .send(WsMessage::Ping(vec![1; 32].into()))
            .await
            .unwrap();
        // The client never reads the server's Pong, which cannot fit this pipe.
        tokio::time::advance(Duration::from_secs(31)).await;
        assert!(timeout(Duration::from_secs(1), received)
            .await
            .unwrap()
            .unwrap()
            .is_err());
    }

    async fn channels() -> (Channel<DuplexStream>, Channel<DuplexStream>) {
        let a = Identity::generate().unwrap();
        let b = Identity::generate().unwrap();
        let mut initiator = a.paired(&b.public, true).unwrap();
        let mut responder = b.paired(&a.public, false).unwrap();
        let mut buffer = [0; 1024];
        let n = initiator.write_message(&[], &mut buffer).unwrap();
        responder
            .read_message(&buffer[..n], &mut [0; 1024])
            .unwrap();
        let n = responder.write_message(&[], &mut buffer).unwrap();
        initiator
            .read_message(&buffer[..n], &mut [0; 1024])
            .unwrap();
        let (a, b) = duplex(256 * 1024);
        let a = WebSocketStream::from_raw_socket(a, Role::Client, Some(websocket_config())).await;
        let b = WebSocketStream::from_raw_socket(b, Role::Server, Some(websocket_config())).await;
        let mut a = Channel::new(a, Cipher::new(initiator).unwrap(), true);
        let mut b = Channel::new(b, Cipher::new(responder).unwrap(), false);
        // Authenticated control frames after version negotiation.
        a.send_sequence = 1;
        a.receive_sequence = 1;
        b.send_sequence = 1;
        b.receive_sequence = 1;
        (a, b)
    }

    #[tokio::test(start_paused = true)]
    async fn pairing_confirmation_can_arrive_after_the_ordinary_frame_budget() {
        let (mut sender, mut receiver) = channels().await;
        let deadline = Instant::now() + Duration::from_secs(120);
        let received = tokio::spawn(async move { receiver.receive_until(deadline).await });
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(31)).await;
        sender
            .send(protocol_envelope::Body::ClientRequest(
                ClientRequest::default(),
            ))
            .await
            .unwrap();
        assert!(matches!(
            received.await.unwrap().unwrap(),
            protocol_envelope::Body::ClientRequest(_)
        ));
    }

    #[tokio::test]
    async fn malformed_authenticated_envelopes_do_not_advance_application_sequence() {
        for fault in 0..7 {
            let (mut sender, mut receiver) = channels().await;
            let mut envelope = ProtocolEnvelope {
                protocol_major: 1,
                envelope_sequence: 1,
                body: Some(protocol_envelope::Body::ClientRequest(
                    ClientRequest::default(),
                )),
                ..Default::default()
            };
            match fault {
                0 => {
                    envelope.body = Some(protocol_envelope::Body::BridgeMessage(
                        BridgeMessage::default(),
                    ))
                }
                1 => envelope.envelope_sequence = 2,
                2 => envelope.protocol_major = 2,
                _ => {}
            }
            let mut plain = TransportFrame {
                frame: Some(transport_frame::Frame::Control(Box::new(envelope))),
            }
            .encode_to_vec();
            match fault {
                3 => plain.extend([0x78, 1]),
                4 => {
                    plain.pop();
                }
                5 => plain.extend(plain.clone()),
                _ => {}
            }
            let mut encrypted = sender.cipher.encrypt(&plain).unwrap();
            if fault == 6 {
                *encrypted.last_mut().unwrap() ^= 1;
            }
            write_binary(&mut sender.ws, encrypted).await.unwrap();
            assert!(receiver.receive().await.is_err(), "fault {fault}");
            assert_eq!(
                receiver.receive_sequence, 1,
                "fault {fault} advanced a control cursor"
            );
            if fault == 6 {
                assert_eq!(receiver.cipher.received, 0);
            }
        }
        let (mut sender, mut receiver) = channels().await;
        sender
            .send(protocol_envelope::Body::ClientRequest(
                ClientRequest::default(),
            ))
            .await
            .unwrap();
        assert!(matches!(
            receiver.receive().await.unwrap(),
            protocol_envelope::Body::ClientRequest(_)
        ));
        assert_eq!(receiver.receive_sequence, 2);
        let sent = sender.cipher.sent;
        assert!(sender.cipher.encrypt(&vec![0; FRAME_LIMIT + 1]).is_err());
        assert_eq!(sender.cipher.sent, sent);
    }

    fn text_update() -> protocol_envelope::Body {
        protocol_envelope::Body::BridgeMessage(BridgeMessage {
            message: Some(bridge_message::Message::RuntimeEvents(RuntimeEventBatch {
                events: vec![RuntimeEvent {
                    event: Some(runtime_event::Event::MessageDelta(MessageDeltaEvent {
                        utf8_delta: vec![b'x'; 48000],
                        ..Default::default()
                    })),
                    ..Default::default()
                }],
                ..Default::default()
            })),
        })
    }

    #[tokio::test]
    async fn urgent_control_overtakes_a_full_bounded_text_queue() {
        let (mut phone, bridge) = channels().await;
        let bridge = bridge.into_connected().unwrap();
        // With no await yet, all 32 ordinary slots are occupied before the writer runs.
        for _ in 0..32 {
            bridge.send(text_update()).unwrap();
        }
        assert!(bridge.send(text_update()).is_err());
        bridge
            .send(protocol_envelope::Body::BridgeMessage(BridgeMessage {
                message: Some(bridge_message::Message::SessionSnapshot(Box::default())),
            }))
            .unwrap();
        let message = timeout(Duration::from_secs(1), phone.receive())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            message,
            protocol_envelope::Body::BridgeMessage(BridgeMessage {
                message: Some(bridge_message::Message::SessionSnapshot(_))
            })
        ));
        // Reordering output must still use the next authenticated wire sequence.
        assert!(matches!(
            phone.receive().await.unwrap(),
            protocol_envelope::Body::BridgeMessage(BridgeMessage {
                message: Some(bridge_message::Message::RuntimeEvents(_))
            })
        ));
    }

    #[tokio::test]
    async fn a_stalled_text_socket_does_not_block_the_independent_stop_reader() {
        let (mut phone, bridge) = channels().await;
        let mut bridge = bridge.into_connected().unwrap();
        for _ in 0..32 {
            bridge.send(text_update()).unwrap();
        }
        // The phone deliberately consumes no text. More than 1 MiB is queued for
        // a 256 KiB duplex buffer, so the writer remains under backpressure.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(bridge.normal.capacity() < 32);
        let stop = ClientRequest {
            request: Some(client_request::Request::SubmitCommand(
                SubmitRemoteCommand {
                    command: Some(RemoteCommand {
                        command_id: "independent-stop-probe".into(),
                        body: Some(remote_command::Body::InterruptTurn(Default::default())),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
            )),
        };
        phone
            .send(protocol_envelope::Body::ClientRequest(stop.clone()))
            .await
            .unwrap();
        assert_eq!(
            timeout(Duration::from_millis(500), bridge.receive())
                .await
                .expect("text backpressure delayed the stop reader")
                .unwrap(),
            protocol_envelope::Body::ClientRequest(stop)
        );
    }
}
