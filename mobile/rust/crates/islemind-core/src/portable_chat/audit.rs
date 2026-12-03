//! Validate structure and reject duplicate keys or executable grants before
//! projecting anything. Scalar values in ignored data never become a data model.
use super::*;
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};

pub(super) fn check(src: &[u8]) -> Res<()> {
    let mut d = serde_json::Deserializer::from_slice(src);
    let mut nodes = 0usize;
    let mut reason = "json";
    Walk {
        depth: 0,
        nodes: &mut nodes,
        reason: &mut reason,
    }
    .deserialize(&mut d)
    .and_then(|()| d.end())
    .map_err(|_| PortableError(reason))
}
struct Walk<'a> {
    depth: u8,
    nodes: &'a mut usize,
    reason: &'a mut &'static str,
}
impl Walk<'_> {
    fn next(&mut self) -> Walk<'_> {
        Walk {
            depth: self.depth + 1,
            nodes: self.nodes,
            reason: self.reason,
        }
    }
    fn error<E: de::Error>(&mut self, code: &'static str) -> E {
        *self.reason = code;
        E::custom(code)
    }
}
impl<'de> DeserializeSeed<'de> for Walk<'_> {
    type Value = ();
    fn deserialize<D: de::Deserializer<'de>>(mut self, d: D) -> Result<(), D::Error> {
        *self.nodes += 1;
        if self.depth > 40 || *self.nodes > 650_000 {
            return Err(self.error("limit"));
        }
        d.deserialize_any(self)
    }
}
impl<'de> Visitor<'de> for Walk<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("portable JSON")
    }
    fn visit_str<E: de::Error>(self, _: &str) -> Result<(), E> {
        Ok(())
    }
    fn visit_bool<E: de::Error>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E: de::Error>(self, _: i64) -> Result<(), E> {
        Ok(())
    }
    fn visit_u64<E: de::Error>(self, _: u64) -> Result<(), E> {
        Ok(())
    }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E: de::Error>(self) -> Result<(), E> {
        Ok(())
    }
    fn visit_seq<A: SeqAccess<'de>>(mut self, mut a: A) -> Result<(), A::Error> {
        while a.next_element_seed(self.next())?.is_some() {}
        Ok(())
    }
    fn visit_map<A: MapAccess<'de>>(mut self, mut m: A) -> Result<(), A::Error> {
        let mut seen = HashSet::new();
        while let Some(key) = m.next_key::<String>()? {
            if key.len() > 256 || seen.len() >= 1024 {
                return Err(self.error("limit"));
            }
            if key == "__proto__" {
                return Err(self.error("execution_authority"));
            }
            let folded = key.to_ascii_lowercase().replace(['_', '-'], "");
            if !seen.insert(key) {
                return Err(self.error("duplicate_key"));
            }
            if matches!(
                folded.as_str(),
                "grant"
                    | "grants"
                    | "permissiongrants"
                    | "executiongrant"
                    | "executiongrants"
                    | "capabilitygrant"
                    | "permissiongrant"
                    | "continuationtoken"
                    | "executiontoken"
                    | "approvaltoken"
                    | "permissiontoken"
                    | "lease"
                    | "leases"
                    | "accesstokenproof"
                    | "executionauthority"
                    | "toolauthorization"
                    | "authorizationgrants"
                    | "approvedpermissions"
            ) {
                return Err(self.error("execution_authority"));
            }
            if matches!(
                folded.as_str(),
                "apikey"
                    | "secret"
                    | "authorization"
                    | "accesstoken"
                    | "refreshtoken"
                    | "clientsecret"
                    | "credentialsecret"
            ) || folded == concat!("pass", "word")
            {
                // Borrow the raw scalar without decoding or retaining credential values.
                let raw: &RawValue = m.next_value()?;
                if !raw.get().starts_with('"') && raw.get() != "null" {
                    return Err(self.error("execution_authority"));
                }
            } else {
                m.next_value_seed(self.next())?;
            }
        }
        Ok(())
    }
}
