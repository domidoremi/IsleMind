//! Canonical wire contract. Cryptographic/state ownership stays outside JS.
use anyhow::{bail, ensure, Context, Result};
use prost::Message;
use prost_types::{DescriptorProto, FieldDescriptorProto, FileDescriptorSet};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

include!(concat!(env!("OUT_DIR"), "/islemind.desktoplink.v1.rs"));
impl AdapterModelSelector {
    pub fn setting_kind(&self) -> i32 {
        if self.kind != 0 {
            self.kind
        } else {
            self.current.as_ref().map(|v| v.kind).unwrap_or(0)
        }
    }
    pub fn selector_id(&self) -> &str {
        if !self.source_selector_id.is_empty() {
            &self.source_selector_id
        } else {
            self.current
                .as_ref()
                .map(|v| v.source_selector_id.as_str())
                .unwrap_or("")
        }
    }
}
// The design's enum values predate Rust's enum-name prefix convention.
#[allow(non_upper_case_globals)]
impl ModelSettingKind {
    pub const Model: Self = Self::ModelSettingModel;
    pub const ReasoningLevel: Self = Self::ModelSettingReasoningLevel;
    pub const Variant: Self = Self::ModelSettingVariant;
    pub const ContextSize: Self = Self::ModelSettingContextSize;
}
#[allow(non_upper_case_globals)]
impl ModelApplyMode {
    pub const ReadOnly: Self = Self::ModelApplyReadOnly;
    pub const UpstreamSession: Self = Self::ModelApplyUpstreamSession;
    pub const BridgeTurnOverride: Self = Self::ModelApplyBridgeTurnOverride;
}
#[allow(non_upper_case_globals)]
impl ModelConfigurationStatus {
    pub const Ready: Self = Self::ModelConfigurationReady;
    pub const Changing: Self = Self::ModelConfigurationChanging;
    pub const Unknown: Self = Self::ModelConfigurationUnknown;
    pub const Unavailable: Self = Self::ModelConfigurationUnavailable;
}
#[allow(non_upper_case_globals)]
impl session_snapshot::State {
    pub const Provisioning: Self = Self::SessionStateProvisioning;
    pub const Ready: Self = Self::SessionStateReady;
    pub const Running: Self = Self::SessionStateRunning;
    pub const WaitingForUser: Self = Self::SessionStateWaitingForUser;
    pub const UnknownOutcome: Self = Self::SessionStateUnknownOutcome;
    pub const Closed: Self = Self::SessionStateClosed;
}
#[allow(non_upper_case_globals)]
impl adapter_reply::Outcome {
    pub const UpstreamRejected: Self = Self::AdapterOutcomeUpstreamRejected;
    pub const UpstreamState: Self = Self::AdapterOutcomeUpstreamState;
    pub const ResultUnknown: Self = Self::AdapterOutcomeResultUnknown;
}
#[allow(non_upper_case_globals)]
impl adapter_model_observation::Source {
    pub const SessionSetup: Self = Self::ModelSourceSessionSetup;
    pub const SetResponse: Self = Self::ModelSourceSetResponse;
    pub const SessionUpdate: Self = Self::ModelSourceSessionUpdate;
}
#[allow(non_upper_case_globals)]
impl adapter_prompt_observed::Source {
    pub const AttributableUpdate: Self = Self::PromptObservationAttributableUpdate;
}
#[allow(non_upper_case_globals)]
impl turn_state_event::State {
    pub const Started: Self = Self::TurnStateStarted;
    pub const Completed: Self = Self::TurnStateCompleted;
    pub const Failed: Self = Self::TurnStateFailed;
    pub const Interrupted: Self = Self::TurnStateInterrupted;
}
pub const DESCRIPTOR: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/desktop-link.bin"));
pub const FRAME_LIMIT: usize = 60 * 1024;
pub const PAGE_LIMIT: usize = 32 * 1024;
pub const IPC_LIMIT: usize = 64 * 1024;

pub mod json_u64 {
    use serde::{Deserialize, Deserializer, Serializer};
    pub fn serialize<S: Serializer>(value: &u64, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&value.to_string())
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
        let s = String::deserialize(d)?;
        let value: u64 = s.parse().map_err(serde::de::Error::custom)?;
        if s != value.to_string() {
            return Err(serde::de::Error::custom("noncanonical u64"));
        }
        Ok(value)
    }
}
pub mod json_i64 {
    use serde::{Deserialize, Deserializer, Serializer};
    pub fn serialize<S: Serializer>(value: &i64, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&value.to_string())
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
        let s = String::deserialize(d)?;
        let v: i64 = s.parse().map_err(serde::de::Error::custom)?;
        if s != v.to_string() {
            return Err(serde::de::Error::custom("noncanonical i64"));
        }
        Ok(v)
    }
}
pub mod json_i64_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    pub fn serialize<S: Serializer>(value: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
        value.map(|v| v.to_string()).serialize(s)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
        Option::<String>::deserialize(d)?
            .map(|s| {
                let v: i64 = s.parse().map_err(serde::de::Error::custom)?;
                if s != v.to_string() {
                    return Err(serde::de::Error::custom("noncanonical i64"));
                }
                Ok(v)
            })
            .transpose()
    }
}

pub fn schema_fingerprint() -> Vec<u8> {
    Sha256::digest(DESCRIPTOR).to_vec()
}
pub fn hash(domain: &[u8], content: &[u8]) -> Vec<u8> {
    let mut h = Sha256::new();
    h.update(domain);
    h.update([0]);
    h.update(content);
    h.finalize().to_vec()
}
pub fn command_digest(cmd: &RemoteCommand) -> Vec<u8> {
    let mut value = cmd.clone();
    value.command_digest.clear();
    hash(b"IsleMind/desktop-link/command/v1", &value.encode_to_vec())
}
pub fn seal_command(mut cmd: RemoteCommand) -> RemoteCommand {
    cmd.command_digest = command_digest(&cmd);
    cmd
}
pub fn target_digest(cmd: &RemoteCommand) -> Result<Vec<u8>> {
    use remote_command::Body;
    let mut bytes = vec![];
    match cmd.body.as_ref().context("missing operation")? {
        Body::CreateSession(v) => {
            bytes.push(1);
            bytes.extend(v.target.as_ref().context("target")?.encode_to_vec());
        }
        body => {
            let target = match body {
                Body::SendMessage(v) => &v.target,
                Body::SteerTurn(v) => &v.target,
                Body::InterruptTurn(v) => &v.target,
                Body::ResolveApproval(v) => &v.target,
                Body::AnswerQuestion(v) => &v.target,
                Body::SetModelOption(v) => &v.target,
                _ => unreachable!(),
            };
            bytes.push(2);
            bytes.extend(target.as_ref().context("target")?.encode_to_vec());
        }
    }
    Ok(hash(b"IsleMind/desktop-link/target/v1", &bytes))
}

static MESSAGES: LazyLock<HashMap<String, DescriptorProto>> = LazyLock::new(|| {
    fn walk(map: &mut HashMap<String, DescriptorProto>, prefix: &str, msgs: &[DescriptorProto]) {
        for msg in msgs {
            let name = format!("{prefix}.{}", msg.name.as_deref().unwrap());
            map.insert(name.clone(), msg.clone());
            walk(map, &name, &msg.nested_type);
        }
    }
    let set = FileDescriptorSet::decode(DESCRIPTOR).unwrap();
    let mut map = HashMap::new();
    for f in set.file {
        walk(
            &mut map,
            &format!(".{}", f.package.unwrap()),
            &f.message_type,
        );
    }
    map
});
static ENUMS: LazyLock<HashMap<String, HashSet<i32>>> = LazyLock::new(|| {
    fn walk(
        map: &mut HashMap<String, HashSet<i32>>,
        prefix: &str,
        enums: &[prost_types::EnumDescriptorProto],
        messages: &[DescriptorProto],
    ) {
        for e in enums {
            map.insert(
                format!("{prefix}.{}", e.name.as_deref().unwrap()),
                e.value.iter().map(|v| v.number.unwrap()).collect(),
            );
        }
        for m in messages {
            walk(
                map,
                &format!("{prefix}.{}", m.name.as_deref().unwrap()),
                &m.enum_type,
                &m.nested_type,
            );
        }
    }
    let set = FileDescriptorSet::decode(DESCRIPTOR).unwrap();
    let mut map = HashMap::new();
    for f in set.file {
        walk(
            &mut map,
            &format!(".{}", f.package.unwrap()),
            &f.enum_type,
            &f.message_type,
        );
    }
    map
});

fn varint(bytes: &[u8], offset: &mut usize) -> Result<u64> {
    let start = *offset;
    let mut value = 0u64;
    for i in 0..10 {
        let b = *bytes.get(*offset).context("truncated varint")?;
        *offset += 1;
        ensure!(i != 9 || b <= 1, "overflow varint");
        value |= ((b & 127) as u64) << (i * 7);
        if b & 128 == 0 {
            ensure!(*offset - start == 1 || b != 0, "noncanonical varint");
            return Ok(value);
        }
    }
    bail!("overflow varint")
}
fn validate_wire(bytes: &[u8], name: &str, depth: usize) -> Result<()> {
    ensure!(depth <= 24, "message nesting limit");
    let desc = MESSAGES.get(name).context("unknown message descriptor")?;
    let mut seen = HashSet::new();
    let mut oneofs = HashSet::new();
    let mut counts = HashMap::<i32, usize>::new();
    let mut pos = 0;
    while pos < bytes.len() {
        let tag = varint(bytes, &mut pos)?;
        let number = (tag >> 3) as i32;
        let wire = tag & 7;
        ensure!(number > 0, "invalid tag");
        let f: &FieldDescriptorProto = desc
            .field
            .iter()
            .find(|f| f.number == Some(number))
            .context("unknown field")?;
        let repeated = f.label == Some(3);
        let count = counts.entry(number).or_default();
        *count += 1;
        ensure!(*count <= 4096, "field count limit");
        ensure!(repeated || seen.insert(number), "duplicate field");
        if let Some(index) = f.oneof_index {
            ensure!(oneofs.insert(index), "duplicate oneof");
        }
        let kind = f.r#type.context("field type")?;
        let expected = match kind {
            1 | 6 | 16 => 1,
            2 | 7 | 15 => 5,
            9 | 11 | 12 => 2,
            _ => 0,
        };
        let packed = repeated && expected != 2 && wire == 2;
        ensure!(wire == expected || packed, "wrong wire type");
        match wire {
            0 => {
                let value = varint(bytes, &mut pos)?;
                if kind == 8 {
                    ensure!(value <= 1, "noncanonical boolean");
                }
                if kind == 14 {
                    ensure!(
                        ENUMS
                            .get(f.type_name.as_deref().context("enum type")?)
                            .context("enum descriptor")?
                            .contains(&(value as i32)),
                        "unknown enum value"
                    );
                }
            }
            1 => {
                if kind == 1 {
                    let bits: [u8; 8] = bytes
                        .get(pos..pos + 8)
                        .context("truncated double")?
                        .try_into()?;
                    ensure!(f64::from_le_bytes(bits).is_finite(), "nonfinite number");
                }
                pos = pos.checked_add(8).context("overflow")?;
            }
            5 => {
                if kind == 2 {
                    let bits: [u8; 4] = bytes
                        .get(pos..pos + 4)
                        .context("truncated float")?
                        .try_into()?;
                    ensure!(f32::from_le_bytes(bits).is_finite(), "nonfinite number");
                }
                pos = pos.checked_add(4).context("overflow")?;
            }
            2 => {
                let len = usize::try_from(varint(bytes, &mut pos)?)?;
                let end = pos.checked_add(len).context("overflow length")?;
                let value = bytes.get(pos..end).context("truncated length")?;
                if kind == 11 {
                    validate_wire(
                        value,
                        f.type_name.as_deref().context("message type")?,
                        depth + 1,
                    )?;
                }
                if kind == 9 {
                    std::str::from_utf8(value)?;
                }
                if packed && expected == 0 {
                    let mut p = 0;
                    let mut entries = 0;
                    while p < value.len() {
                        let n = varint(value, &mut p)?;
                        entries += 1;
                        ensure!(entries <= 4096, "packed field count limit");
                        if kind == 8 {
                            ensure!(n <= 1, "noncanonical packed boolean");
                        }
                        if kind == 14 {
                            ensure!(
                                ENUMS
                                    .get(f.type_name.as_deref().context("enum type")?)
                                    .context("enum descriptor")?
                                    .contains(&(n as i32)),
                                "unknown packed enum"
                            );
                        }
                    }
                }
                if packed && expected == 1 {
                    ensure!(len % 8 == 0, "packed fixed64");
                    if kind == 1 {
                        for bytes in value.as_chunks::<8>().0 {
                            ensure!(
                                f64::from_le_bytes(*bytes).is_finite(),
                                "nonfinite packed number"
                            );
                        }
                    }
                }
                if packed && expected == 5 {
                    ensure!(len % 4 == 0, "packed fixed32");
                    if kind == 2 {
                        for bytes in value.as_chunks::<4>().0 {
                            ensure!(
                                f32::from_le_bytes(*bytes).is_finite(),
                                "nonfinite packed number"
                            );
                        }
                    }
                }
                pos = end;
            }
            _ => bail!("unsupported wire type"),
        }
        ensure!(pos <= bytes.len(), "truncated field");
    }
    Ok(())
}
pub fn decode_strict<M: Message + Default>(bytes: &[u8], name: &str, limit: usize) -> Result<M> {
    ensure!(bytes.len() <= limit, "frame size limit");
    validate_wire(bytes, &format!(".islemind.desktoplink.v1.{name}"), 0)?;
    let value = M::decode(bytes)?;
    ensure!(value.encode_to_vec() == bytes, "noncanonical message");
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unknown_duplicate_and_noncanonical() {
        let msg = ClientHello {
            client_build: "test".into(),
            ..Default::default()
        };
        let bytes = msg.encode_to_vec();
        assert!(decode_strict::<ClientHello>(&bytes, "ClientHello", 100).is_ok());
        let mut duplicate = bytes.clone();
        duplicate.extend(&bytes);
        assert!(decode_strict::<ClientHello>(&duplicate, "ClientHello", 100).is_err());
        assert!(decode_strict::<ClientHello>(&[0x78, 1], "ClientHello", 100).is_err());
        assert!(decode_strict::<ClientHello>(&[0x0a, 0x80, 0], "ClientHello", 100).is_err());
        assert!(decode_strict::<ClientHello>(&bytes, "ClientHello", 1).is_err());
    }
    #[test]
    fn revisions_are_lossless_in_json() {
        let value = SendMessage {
            expected_model_revision: u64::MAX,
            ..Default::default()
        };
        let json = serde_json::to_string(&value).unwrap();
        assert!(json.contains("18446744073709551615"));
        assert_eq!(
            serde_json::from_str::<SendMessage>(&json)
                .unwrap()
                .expected_model_revision,
            u64::MAX
        );
    }
}
