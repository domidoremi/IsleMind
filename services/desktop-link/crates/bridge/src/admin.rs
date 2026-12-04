//! These operations are exposed only on the desktop's user-ACL IPC, never on WebSocket.
use crate::service::Service;
use anyhow::{ensure, Context, Result};
use desktop_link_core::authority::Grant;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
#[cfg(windows)]
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum LocalAction {
    Status,
    CreateOffer {
        endpoint: String,
    },
    Confirm {
        offer_id: String,
        sas: String,
    },
    SetGrants {
        client_device_id: String,
        pairing_epoch: String,
        grants: Vec<GrantChoice>,
    },
    Revoke {
        client_device_id: String,
        pairing_epoch: String,
    },
    RebuildEventCache,
    Shutdown,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrantChoice {
    project_index: usize,
    profile_index: usize,
    permissions: Vec<i32>,
}
pub fn execute(service: &Arc<Service>, action: LocalAction) -> Result<Value> {
    Ok(match action {
        LocalAction::Status => {
            let a = service.authority.lock().unwrap();
            let peers=a.local_peers()?.iter().map(|p|Ok(json!({"clientDeviceId":p.device,"pairingEpoch":p.epoch,"grants":a.grants(p)?}))).collect::<Result<Vec<Value>>>()?;
            let offers = service
                .offers
                .lock()
                .unwrap()
                .0
                .iter()
                .filter(|(_, v)| v.deadline > std::time::Instant::now())
                .map(|(id, v)| json!({"offerId":id,"sas":v.sas,"confirmed":v.confirmed}))
                .collect::<Vec<_>>();
            json!({"deviceId":a.device,"controlRevision":a.store.revision()?.to_string(),"offlineTest":service.config.offline_test,"realProductCompatibility":0,"devices":peers,"offers":offers,"projects":service.config.projects,"profiles":service.config.profiles})
        }
        LocalAction::CreateOffer { endpoint } => {
            ensure!(
                endpoint.starts_with("ws://") || endpoint.starts_with("wss://"),
                "websocket endpoint required"
            );
            let offer = service.offers.lock().unwrap().create(&endpoint)?;
            let mut payload = zeroize::Zeroizing::new(serde_json::to_string(&offer)?);
            let qr = qrcode::QrCode::new(payload.as_bytes())?
                .render::<qrcode::render::svg::Color>()
                .min_dimensions(320, 320)
                .build();
            zeroize::Zeroize::zeroize(&mut *payload);
            json!({"offerId":offer.offer_id,"expiresAtMs":offer.expires_at_ms,"qrSvg":qr})
        }
        LocalAction::Confirm { offer_id, sas } => {
            service.offers.lock().unwrap().confirm(&offer_id, &sas)?;
            json!({"confirmed":true})
        }
        LocalAction::SetGrants {
            client_device_id,
            pairing_epoch,
            grants,
        } => {
            let mut a = service.authority.lock().unwrap();
            let peer = a
                .local_peers()?
                .into_iter()
                .find(|p| p.device == client_device_id && p.epoch == pairing_epoch)
                .context("paired device")?;
            let mut result = vec![];
            for g in grants {
                let p = service
                    .config
                    .projects
                    .get(g.project_index)
                    .context("configured project")?;
                let profile = service
                    .config
                    .profiles
                    .get(g.profile_index)
                    .context("configured profile")?;
                result.push(Grant {
                    environment: p.environment.clone(),
                    project: p.id.clone(),
                    profile: profile.id.clone(),
                    scope_revision: p.scope_revision,
                    capability_revision: profile.capability_revision.clone(),
                    permissions: g.permissions,
                });
            }
            a.set_grants_local(&peer, &result)?;
            // Every connected client rechecks grants on its next request. Reconnect also refreshes the catalog.
            json!({"saved":true,"reconnectRequired":true})
        }
        LocalAction::Revoke {
            client_device_id,
            pairing_epoch,
        } => {
            let mut a = service.authority.lock().unwrap();
            let peer = a
                .local_peers()?
                .into_iter()
                .find(|p| p.device == client_device_id && p.epoch == pairing_epoch)
                .context("paired device")?;
            a.revoke(&peer)?;
            json!({"revoked":true})
        }
        LocalAction::Shutdown => {
            let _ = service.shutdown.send(true);
            json!({"shuttingDown":true})
        }
        LocalAction::RebuildEventCache => {
            // Active Agent output must not race an intentional cache reset.
            ensure!(
                service
                    .authority
                    .lock()
                    .unwrap()
                    .store
                    .snapshots()?
                    .iter()
                    .all(|s| matches!(s.state, 5 | 6)),
                "close Agent sessions before rebuilding cache"
            );
            service
                .authority
                .lock()
                .unwrap()
                .store
                .rebuild_event_cache()?;
            json!({"rebuilt":true,"historyComplete":false})
        }
    })
}
pub fn pipe_name(directory: &Path) -> String {
    format!(
        r"\\.\pipe\IsleMind.DesktopLink.{}",
        hex::encode(desktop_link_core::protocol::hash(
            b"IsleMind/desktop-link/admin/v1",
            directory.to_string_lossy().to_lowercase().as_bytes()
        ))
    )
}
#[cfg(windows)]
async fn read_packet<S: AsyncRead + Unpin>(s: &mut S) -> Result<Vec<u8>> {
    let size = s.read_u32_le().await? as usize;
    ensure!((1..=65536).contains(&size), "IPC packet size");
    let mut v = vec![0; size];
    s.read_exact(&mut v).await?;
    Ok(v)
}
#[cfg(windows)]
async fn write_packet<S: AsyncWrite + Unpin>(s: &mut S, v: &[u8]) -> Result<()> {
    ensure!(v.len() <= 65536, "IPC reply size");
    s.write_u32_le(v.len() as u32).await?;
    s.write_all(v).await?;
    s.flush().await?;
    Ok(())
}

#[cfg(windows)]
pub async fn request(directory: &Path, action: Value) -> Result<Value> {
    let mut socket =
        tokio::net::windows::named_pipe::ClientOptions::new().open(pipe_name(directory))?;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        write_packet(&mut socket, &serde_json::to_vec(&action)?).await?;
        Ok(serde_json::from_slice(&read_packet(&mut socket).await?)?)
    })
    .await?
}
#[cfg(windows)]
pub async fn serve(service: Arc<Service>, directory: &Path) -> Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let name = pipe_name(directory);
    let descriptor = security::Descriptor::current_user()?;
    let create = |first| -> Result<_> {
        let mut attributes = descriptor.attributes();
        Ok(unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .max_instances(4)
                .create_with_security_attributes_raw(
                    &name,
                    (&mut attributes as *mut windows_sys::Win32::Security::SECURITY_ATTRIBUTES)
                        .cast(),
                )?
        })
    };
    let mut socket = create(true)?;
    let mut shutdown = service.shutdown.subscribe();
    loop {
        tokio::select! {v=socket.connect()=>v?,_=shutdown.changed()=>return Ok(())};
        let mut connected = socket;
        socket = create(false)?;
        let service = service.clone();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                let bytes = read_packet(&mut connected).await?;
                let result = serde_json::from_slice::<LocalAction>(&bytes)
                    .map_err(Into::into)
                    .and_then(|action| execute(&service, action));
                let value = match result {
                    Ok(v) => json!({"ok":true,"value":v}),
                    Err(_) => json!({"ok":false,"error":"Desktop action was not confirmed"}),
                };
                write_packet(&mut connected, &serde_json::to_vec(&value)?).await
            })
            .await;
        });
    }
}
#[cfg(windows)]
pub(crate) mod security {
    use super::*;
    use windows_sys::Win32::{
        Foundation::*,
        Security::{Authorization::*, *},
        System::Threading::*,
    };
    pub struct Descriptor(*mut std::ffi::c_void);
    unsafe impl Send for Descriptor {}
    unsafe impl Sync for Descriptor {}
    impl Descriptor {
        pub fn current_user() -> Result<Self> {
            unsafe {
                let mut token = std::ptr::null_mut();
                ensure!(
                    OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) != 0,
                    "process token"
                );
                let mut size = 0;
                GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut size);
                let mut bytes =
                    vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
                let success = GetTokenInformation(
                    token,
                    TokenUser,
                    bytes.as_mut_ptr().cast(),
                    size,
                    &mut size,
                );
                CloseHandle(token);
                ensure!(success != 0, "token SID");
                let user = &*(bytes.as_ptr() as *const TOKEN_USER);
                let mut sid = std::ptr::null_mut();
                ensure!(
                    ConvertSidToStringSidW(user.User.Sid, &mut sid) != 0,
                    "SID string"
                );
                let mut len = 0;
                while *sid.add(len) != 0 {
                    len += 1;
                }
                let sid_text = String::from_utf16(std::slice::from_raw_parts(sid, len));
                LocalFree(sid.cast());
                let sddl = format!("D:P(A;;GA;;;{})", sid_text?);
                let wide = sddl.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
                let mut pointer = std::ptr::null_mut();
                ensure!(
                    ConvertStringSecurityDescriptorToSecurityDescriptorW(
                        wide.as_ptr(),
                        SDDL_REVISION_1,
                        &mut pointer,
                        std::ptr::null_mut()
                    ) != 0,
                    "IPC ACL"
                );
                Ok(Self(pointer))
            }
        }
        pub fn attributes(&self) -> SECURITY_ATTRIBUTES {
            SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: self.0,
                bInheritHandle: 0,
            }
        }
    }
    impl Drop for Descriptor {
        fn drop(&mut self) {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}
