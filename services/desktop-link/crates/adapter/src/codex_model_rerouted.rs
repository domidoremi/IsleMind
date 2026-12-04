//! A pinned App Server routing declaration, not a backend execution attestation.
use anyhow::{ensure, Context, Result};
use desktop_link_protocol::{hash, turn_model_report, TurnModelReport};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ModelRerouted {
    pub thread: String,
    pub turn: String,
    pub from_model: String,
    pub to_model: String,
}

impl ModelRerouted {
    pub fn parse(notification: &Value) -> Result<Self> {
        ensure!(
            notification["method"] == "model/rerouted" && notification.get("id").is_none(),
            "native reroute must be a notification"
        );
        let p = &notification["params"];
        // Codex 0.172.0 ModelRerouteReason has exactly this one value. Do not
        // silently give future reasons an interpretation the pinned schema lacks.
        ensure!(
            p["reason"] == "highRiskCyberActivity",
            "unsupported native reroute reason"
        );
        let model = |field: &str| -> Result<String> {
            let value = p[field].as_str().context("native reroute model")?;
            ensure!(
                !value.trim().is_empty()
                    && value.len() <= 256
                    && !value.chars().any(char::is_control),
                "native reroute model bound"
            );
            Ok(value.into())
        };
        Ok(Self {
            thread: crate::codex::identifier(&p["threadId"])?.into(),
            turn: crate::codex::identifier(&p["turnId"])?.into(),
            from_model: model("fromModel")?,
            to_model: model("toModel")?,
        })
    }

    pub fn report(&self) -> TurnModelReport {
        TurnModelReport {
            kind: turn_model_report::Kind::TurnModelReportAutoRoute as i32,
            // The notification provides neither a provider nor execution proof.
            provider_display_name: String::new(),
            model_display_id: self.to_model.clone(),
            // A highRiskCyberActivity reroute does not assert model fallback.
            fallback_reported: false,
        }
    }
}

pub(crate) fn source_digest(notification: &Value) -> Result<Vec<u8>> {
    let source = serde_json::to_vec(notification)?;
    ensure!(source.len() <= 64 * 1024, "native reroute source bound");
    // Commits to the complete parsed notification, including from/reason and
    // forward-compatible fields. It is not a hash of raw transport whitespace.
    Ok(hash(b"IsleMind/desktop-link/codex-model-rerouted/v1", &source).to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn notification() -> Value {
        json!({"method":"model/rerouted","params":{"threadId":"thread","turnId":"turn","fromModel":"requested","toModel":"routed","reason":"highRiskCyberActivity"}})
    }

    #[test]
    fn reroute_is_a_routing_report_without_provider_or_fallback_claim() {
        let value = notification();
        let notice = ModelRerouted::parse(&value).unwrap();
        let report = notice.report();
        assert_eq!(notice.from_model, "requested");
        assert_eq!(
            report.kind,
            turn_model_report::Kind::TurnModelReportAutoRoute as i32
        );
        assert_eq!(report.model_display_id, "routed");
        assert!(report.provider_display_name.is_empty());
        assert!(!report.fallback_reported);
        assert_eq!(
            source_digest(&value).unwrap(),
            hash(
                b"IsleMind/desktop-link/codex-model-rerouted/v1",
                &serde_json::to_vec(&value).unwrap()
            )
        );
        let mut extra = value.clone();
        extra["params"]["future"] = json!("source evidence");
        assert_eq!(ModelRerouted::parse(&extra).unwrap(), notice);
        assert_ne!(
            source_digest(&extra).unwrap(),
            source_digest(&value).unwrap()
        );
    }

    #[test]
    fn reroute_requires_all_pinned_fields_and_rejects_uninterpretable_values() {
        for field in ["threadId", "turnId", "fromModel", "toModel", "reason"] {
            let mut missing = notification();
            missing["params"].as_object_mut().unwrap().remove(field);
            assert!(ModelRerouted::parse(&missing).is_err(), "missing {field}");
            for value in [Value::Null, json!(42), json!("")] {
                let mut invalid = notification();
                invalid["params"][field] = value;
                assert!(ModelRerouted::parse(&invalid).is_err(), "invalid {field}");
            }
        }
        for field in ["fromModel", "toModel"] {
            for value in ["x".repeat(257), " ".into(), "model\nforged".into()] {
                let mut invalid = notification();
                invalid["params"][field] = json!(value);
                assert!(ModelRerouted::parse(&invalid).is_err());
            }
        }
        for field in ["threadId", "turnId"] {
            let mut invalid = notification();
            invalid["params"][field] = json!("x".repeat(513));
            assert!(ModelRerouted::parse(&invalid).is_err());
        }
        let mut future_reason = notification();
        future_reason["params"]["reason"] = json!("capacityFallback");
        assert!(ModelRerouted::parse(&future_reason).is_err());
        let mut request = notification();
        request["id"] = json!(1);
        assert!(ModelRerouted::parse(&request).is_err());
        let mut oversized = notification();
        oversized["extra"] = json!("x".repeat(64 * 1024));
        assert!(source_digest(&oversized).is_err());
    }
}
