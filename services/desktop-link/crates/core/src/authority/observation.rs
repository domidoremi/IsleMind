//! Read preparation and response validation leave the ledger and barrier intact.
use super::*;

impl Authority {
    pub fn prepare_unknown_observation(
        &self,
        peer: &Peer,
        request: &ReadUnknownObservation,
        request_id: &str,
    ) -> Result<AdapterReconcile> {
        ensure!(
            request.request_nonce.len() == 16
                && request.command_digest.len() == 32
                && request.target_digest.len() == 32
                && request_id.len() == 32
                && hex::decode(request_id)?.len() == 16,
            "observation identity"
        );
        let mut statement = self.store.control.prepare(
            "SELECT peer,epoch,receipt,attempt FROM ledger WHERE id=? AND digest=? AND status=9 AND barrier=1 AND resolution IS NULL LIMIT 2",
        )?;
        let rows = statement
            .query_map(params![request.command_id, request.command_digest], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        ensure!(rows.len() == 1, "unknown command not found or ambiguous");
        let (owner, pairing_epoch, bytes, attempt) = &rows[0];
        let receipt = CommandReceipt::decode(bytes.as_slice())?;
        let command = self
            .store
            .command(owner, pairing_epoch, &request.command_id)?;
        ensure!(
            receipt.command_id == request.command_id
                && receipt.client_device_id == *owner
                && receipt.pairing_epoch == *pairing_epoch
                && command.client_device_id == *owner
                && command.pairing_epoch == *pairing_epoch
                && command.command_id == request.command_id
                && command.command_digest == request.command_digest
                && command_digest(&command) == request.command_digest
                && receipt.command_digest == request.command_digest
                && receipt.target_digest == request.target_digest
                && target_digest(&command)? == request.target_digest
                && receipt.blocker_id.as_ref() == Some(&request.blocker_id)
                && receipt.operation
                    == operation(command.body.as_ref().context("operation")?) as i32,
            "observation command binding"
        );
        let snapshot = self.readable_snapshot(
            peer,
            receipt.session_id.as_deref().context("unknown session")?,
        )?;
        ensure!(
            snapshot.unresolved_unknown_count > 0
                && self.grants(peer)?.iter().any(|grant| {
                    grant.environment == snapshot.environment_id
                        && grant.project == snapshot.project_id
                        && grant.profile == snapshot.agent_profile_id
                        && grant.scope_revision == snapshot.scope_revision
                        && Some(&grant.capability_revision) == snapshot.capability_revision.as_ref()
                        && grant
                            .permissions
                            .contains(&(PairingPermission::ReconcileUnknown as i32))
                }),
            "observation permission"
        );
        if let Some(target) = command.body.as_ref().and_then(body_target) {
            ensure!(
                target.session_id == snapshot.session_id
                    && target.device_id == self.device
                    && target.environment_id == snapshot.environment_id
                    && target.project_id == snapshot.project_id
                    && Some(&target.agent_instance_id) == snapshot.agent_instance_id.as_ref(),
                "observation target binding"
            );
        }
        let attempt = attempt.as_deref().context("unknown dispatch attempt")?;
        let refs = self
            .store
            .native_refs(owner, pairing_epoch, &request.command_id, attempt)?;
        if let Some(refs) = &refs {
            ensure!(
                refs.session_id == snapshot.session_id
                    && refs.command_id == request.command_id
                    && refs.dispatch_attempt_id == attempt
                    && !refs.runtime_epoch.is_empty()
                    && !refs.upstream_session_id.is_empty()
                    && command
                        .body
                        .as_ref()
                        .and_then(body_target)
                        .is_none_or(|target| target.runtime_epoch == refs.runtime_epoch),
                "observation native binding"
            );
        }
        Ok(AdapterReconcile {
            session_id: snapshot.session_id,
            command_id: request.command_id.clone(),
            dispatch_attempt_id: attempt.into(),
            runtime_epoch: snapshot.runtime_epoch.unwrap_or_default(),
            upstream_session_id: refs.as_ref().map(|r| r.upstream_session_id.clone()),
            upstream_operation_id: refs.as_ref().map(|r| r.upstream_operation_id.clone()),
            upstream_turn_id: refs.as_ref().and_then(|r| r.upstream_turn_id.clone()),
            original_runtime_epoch: refs.map(|r| r.runtime_epoch).unwrap_or_default(),
            operation: receipt.operation,
            request_id: request_id.into(),
            command_digest: request.command_digest.clone(),
            target_digest: request.target_digest.clone(),
            blocker_id: request.blocker_id.clone(),
        })
    }

    pub fn validate_unknown_observation(
        &self,
        peer: &Peer,
        request: &ReadUnknownObservation,
        expected: &AdapterReconcile,
        observation: &AdapterReconcileObservation,
    ) -> Result<()> {
        ensure!(
            self.prepare_unknown_observation(peer, request, &expected.request_id)? == *expected
                && observation.request.as_ref() == Some(expected),
            "observation changed or misattributed"
        );
        match adapter_reconcile_observation::Result::try_from(observation.result)? {
            adapter_reconcile_observation::Result::MetadataObserved => ensure!(
                expected.upstream_session_id.is_some()
                    && expected.runtime_epoch == expected.original_runtime_epoch
                    && matches!(
                        observation.thread_status.as_str(),
                        "notLoaded" | "idle" | "systemError" | "active"
                    )
                    && observation.evidence_digest.len() == 32,
                "observation metadata evidence"
            ),
            adapter_reconcile_observation::Result::Unavailable => ensure!(
                observation.thread_status.is_empty() && observation.evidence_digest.is_empty(),
                "unavailable observation contains evidence"
            ),
            _ => bail!("observation result required"),
        }
        use adapter_reconcile_observation::TurnResult;
        ensure!(
            observation.scanned_pages <= 3
                && observation.scanned_turns <= observation.scanned_pages * 20
                && (!observation.page_limit_reached || observation.scanned_pages == 3),
            "observation scan bounds"
        );
        let metadata =
            observation.result == adapter_reconcile_observation::Result::MetadataObserved as i32;
        if !metadata {
            ensure!(
                observation.scanned_pages == 0
                    && observation.scanned_turns == 0
                    && !observation.page_limit_reached,
                "unavailable metadata cannot contain a turn scan"
            );
        }
        let no_target_evidence = observation.turn_id.is_none()
            && observation.turn_status.is_empty()
            && observation.turn_evidence_digest.is_empty()
            && !observation.page_limit_reached;
        match TurnResult::try_from(observation.turn_result)? {
            TurnResult::NotRequested => ensure!(
                expected.upstream_turn_id.is_none()
                    && no_target_evidence
                    && observation.scanned_turns == 0
                    && observation.scanned_pages == 0,
                "unrequested turn observation"
            ),
            TurnResult::Unavailable => ensure!(
                expected.upstream_turn_id.is_some() && no_target_evidence,
                "unavailable turn observation"
            ),
            result @ (TurnResult::Observed | TurnResult::NotObserved) => {
                ensure!(
                    metadata
                        && expected.upstream_turn_id.as_ref().is_some_and(|id| {
                            !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control)
                        })
                        && observation.scanned_pages > 0
                        && observation.turn_evidence_digest.len() == 32,
                    "turn observation evidence"
                );
                if result == TurnResult::Observed {
                    ensure!(
                        observation.turn_id == expected.upstream_turn_id
                            && observation.scanned_turns > 0
                            && !observation.page_limit_reached
                            && matches!(
                                observation.turn_status.as_str(),
                                "completed" | "interrupted" | "failed" | "inProgress"
                            ),
                        "observed turn binding"
                    );
                } else {
                    ensure!(
                        observation.turn_id.is_none() && observation.turn_status.is_empty(),
                        "unobserved turn cannot report target status"
                    );
                }
            }
            _ => bail!("turn observation result required"),
        }
        Ok(())
    }
}
