//! Draft -> outbox is a single SQLCipher transaction. Creating never consumes the text.
use crate::{protocol::*, store::Store};
use anyhow::{ensure, Context, Result};
use prost::Message;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Destination {
    New { target: CreateSessionTarget },
    Existing { target: ExistingSessionTarget },
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub client_device_id: String,
    pub pairing_epoch: String,
    pub destination: Destination,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub id: String,
    pub revision: String,
    pub text: String,
    pub binding: Binding,
    pub create_command_id: Option<String>,
    pub session_id: Option<String>,
}
impl Store {
    pub fn drafts(&self) -> Result<Vec<Draft>> {
        let mut stmt=self.control.prepare("SELECT d.id,d.revision,d.text,d.target,w.create_id,w.session FROM drafts d LEFT JOIN submission_workflows w ON w.draft=d.id ORDER BY d.rowid DESC LIMIT 100")?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, u64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Vec<u8>>(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter()
            .map(|(id, revision, text, b, create_command_id, session_id)| {
                Ok(Draft {
                    id,
                    revision: revision.to_string(),
                    text,
                    binding: serde_json::from_slice(&b)?,
                    create_command_id,
                    session_id,
                })
            })
            .collect()
    }
    pub fn save_draft(
        &mut self,
        id: &str,
        previous: Option<u64>,
        binding: &Binding,
        text: &str,
    ) -> Result<u64> {
        ensure!(
            id.len() == 32 && hex::decode(id)?.len() == 16 && text.len() <= 48 * 1024,
            "draft bounds"
        );
        let tx = self.control.transaction()?;
        let actual: Option<(u64, Vec<u8>)> = tx
            .query_row("SELECT revision,target FROM drafts WHERE id=?", [id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        ensure!(
            actual.as_ref().map(|v| v.0) == previous,
            "draft revision mismatch"
        );
        let workflow: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM submission_workflows WHERE draft=?)",
            [id],
            |r| r.get(0),
        )?;
        if workflow {
            ensure!(
                actual
                    .as_ref()
                    .is_some_and(
                        |v| serde_json::from_slice::<Binding>(&v.1).ok().as_ref() == Some(binding)
                    ),
                "workflow destination is pinned"
            );
        }
        let count: u64 = tx.query_row("SELECT count(*) FROM drafts", [], |r| r.get(0))?;
        ensure!(actual.is_some() || count < 100, "draft quota");
        let revision = previous
            .unwrap_or(0)
            .checked_add(1)
            .context("draft revision exhausted")?;
        tx.execute("INSERT INTO drafts VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,target=excluded.target,text=excluded.text",params![id,revision,serde_json::to_vec(binding)?,text])?;
        tx.commit()?;
        Ok(revision)
    }
    pub fn promote_draft(&mut self, id: &str, revision: u64, cmd: &RemoteCommand) -> Result<()> {
        ensure!(
            cmd.command_digest == command_digest(cmd) && cmd.encoded_len() <= FRAME_LIMIT,
            "draft command digest"
        );
        let tx = self.control.transaction()?;
        let old: Option<Vec<u8>> = tx
            .query_row(
                "SELECT command FROM outbox WHERE id=?",
                [&cmd.command_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(old) = old {
            ensure!(old == cmd.encode_to_vec(), "outbox id conflict");
            return Ok(());
        }
        let (actual, bytes, text): (u64, Vec<u8>, String) = tx.query_row(
            "SELECT revision,target,text FROM drafts WHERE id=?",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let binding: Binding = serde_json::from_slice(&bytes)?;
        ensure!(
            actual == revision
                && binding.client_device_id == cmd.client_device_id
                && binding.pairing_epoch == cmd.pairing_epoch,
            "draft revision or identity mismatch"
        );
        let create = matches!(cmd.body, Some(remote_command::Body::CreateSession(_)));
        match (
            binding.destination,
            cmd.body.as_ref().context("draft operation")?,
        ) {
            (Destination::New { target }, remote_command::Body::CreateSession(v)) => {
                ensure!(v.target.as_ref() == Some(&target), "draft create target");
                tx.execute(
                    "INSERT INTO submission_workflows(draft,create_id) VALUES(?,?)",
                    params![id, cmd.command_id],
                )?;
            }
            (destination, remote_command::Body::SendMessage(v)) => {
                let t = v.target.as_ref().context("send target")?;
                let payload = v.payload.as_ref().context("send payload")?;
                ensure!(
                    payload.text == text
                        && !text.trim().is_empty()
                        && payload.expected_model_revision > 0,
                    "draft text and model confirmation"
                );
                match destination {
                    Destination::New { target } => {
                        let session:Option<String>=tx.query_row("SELECT session FROM submission_workflows WHERE draft=? AND send_id IS NULL",[id],|r|r.get(0))?;
                        ensure!(
                            session.as_deref() == Some(&t.session_id)
                                && target.device_id == t.device_id
                                && target.environment_id == t.environment_id
                                && target.project_id == t.project_id
                                && target.scope_revision == t.scope_revision
                                && target.capability_revision == t.capability_revision,
                            "created workflow session mismatch"
                        );
                        tx.execute(
                            "UPDATE submission_workflows SET send_id=? WHERE draft=?",
                            params![cmd.command_id, id],
                        )?;
                    }
                    Destination::Existing { target } => {
                        let mut expected = target;
                        expected.expected_session_revision = t.expected_session_revision;
                        ensure!(expected == *t, "draft existing target mismatch");
                    }
                }
            }
            _ => anyhow::bail!("draft operation mismatch"),
        }
        let count: u64 = tx.query_row("SELECT count(*) FROM outbox", [], |r| r.get(0))?;
        ensure!(count < 10000, "outbox quota");
        tx.execute(
            "INSERT INTO outbox(id,command,digest,client_device_id,pairing_epoch) VALUES(?,?,?,?,?)",
            params![cmd.command_id, cmd.encode_to_vec(), cmd.command_digest, cmd.client_device_id, cmd.pairing_epoch],
        )?;
        if !create {
            tx.execute(
                "DELETE FROM drafts WHERE id=? AND revision=?",
                params![id, revision],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn existing_session_draft_is_consumed_once_with_its_reviewed_revision() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path(), &[1; 32], &[2; 32]).unwrap();
        let id = crate::new_id();
        let target = ExistingSessionTarget {
            device_id: "pc".into(),
            project_id: "project".into(),
            session_id: "session".into(),
            expected_session_revision: 7,
            ..Default::default()
        };
        let binding = Binding {
            client_device_id: "phone".into(),
            pairing_epoch: "epoch".into(),
            destination: Destination::Existing {
                target: target.clone(),
            },
        };
        store.save_draft(&id, None, &binding, "hello").unwrap();
        let revision = store.save_draft(&id, Some(1), &binding, "hello").unwrap();
        let send = seal_command(RemoteCommand {
            command_id: crate::new_id(),
            client_device_id: "phone".into(),
            pairing_epoch: "epoch".into(),
            body: Some(remote_command::Body::SendMessage(SendMessageCommand {
                target: Some(ExistingSessionTarget {
                    expected_session_revision: 9,
                    ..target
                }),
                payload: Some(SendMessage {
                    text: "hello".into(),
                    expected_model_revision: 3,
                    ..Default::default()
                }),
            })),
            ..Default::default()
        });
        assert!(store.promote_draft(&id, 1, &send).is_err());
        let drafts = store.drafts().unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].text, "hello");
        assert_eq!(drafts[0].revision, revision.to_string());
        assert!(store.outbox().unwrap().is_empty());

        store.promote_draft(&id, revision, &send).unwrap();
        assert!(store.drafts().unwrap().is_empty());
        assert_eq!(store.outbox().unwrap().len(), 1);
        drop(store);

        let mut reopened = Store::open(dir.path(), &[1; 32], &[2; 32]).unwrap();
        assert!(reopened.drafts().unwrap().is_empty());
        reopened.promote_draft(&id, revision, &send).unwrap();
        assert_eq!(reopened.outbox().unwrap().len(), 1);
    }

    #[test]
    fn create_keeps_draft_and_send_requires_the_authenticated_created_session() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path(), &[1; 32], &[2; 32]).unwrap();
        let id = crate::new_id();
        let target = CreateSessionTarget {
            device_id: "pc".into(),
            project_id: "project".into(),
            ..Default::default()
        };
        let binding = Binding {
            client_device_id: "phone".into(),
            pairing_epoch: "epoch".into(),
            destination: Destination::New {
                target: target.clone(),
            },
        };
        store.save_draft(&id, None, &binding, "hello").unwrap();
        let create = seal_command(RemoteCommand {
            command_id: crate::new_id(),
            client_device_id: "phone".into(),
            pairing_epoch: "epoch".into(),
            body: Some(remote_command::Body::CreateSession(CreateSessionCommand {
                target: Some(target),
                payload: Some(CreateSession {}),
            })),
            ..Default::default()
        });
        store.promote_draft(&id, 1, &create).unwrap();
        store.promote_draft(&id, 1, &create).unwrap();
        assert_eq!(store.drafts().unwrap().len(), 1);
        let mut send = seal_command(RemoteCommand {
            command_id: crate::new_id(),
            client_device_id: "phone".into(),
            pairing_epoch: "epoch".into(),
            body: Some(remote_command::Body::SendMessage(SendMessageCommand {
                target: Some(ExistingSessionTarget {
                    device_id: "pc".into(),
                    project_id: "project".into(),
                    session_id: "wrong".into(),
                    ..Default::default()
                }),
                payload: Some(SendMessage {
                    text: "hello".into(),
                    expected_model_revision: 1,
                    ..Default::default()
                }),
            })),
            ..Default::default()
        });
        assert!(store.promote_draft(&id, 1, &send).is_err());
        let receipt = CommandReceipt {
            bridge_identity_epoch: "identity".into(),
            client_device_id: create.client_device_id.clone(),
            pairing_epoch: create.pairing_epoch.clone(),
            command_id: create.command_id.clone(),
            operation: RemoteOperation::CreateSession as i32,
            command_digest: create.command_digest.clone(),
            target_digest: target_digest(&create).unwrap(),
            ledger_revision: 1,
            status: CommandStatus::Succeeded as i32,
            session_id: Some("right".into()),
            ..Default::default()
        };
        store.apply_receipt(&receipt).unwrap();
        if let Some(remote_command::Body::SendMessage(v)) = send.body.as_mut() {
            v.target.as_mut().unwrap().session_id = "right".into();
        }
        send = seal_command(send);
        store.promote_draft(&id, 1, &send).unwrap();
        assert!(store.drafts().unwrap().is_empty());
        assert_eq!(store.outbox().unwrap().len(), 2);
    }
}
