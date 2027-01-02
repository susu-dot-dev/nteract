//! Strict `clientDataJSON` verification matching `internal/webauthn/clientdata.go`.

use std::fmt;

use authsu_http::strict::ValidatedDiscard;
use authsu_input::RelyingParty;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use subtle::ConstantTimeEq;

use crate::webauthn::register::decode_base64url;
use crate::webauthn::WebAuthnError;

/// Maximum accepted byte length of decoded `clientDataJSON`.
pub const MAX_CLIENT_DATA_JSON: usize = 2048;

const CREATE_TYPE: &str = "webauthn.create";
const CHECKED_MEMBERS: [&str; 5] = ["type", "challenge", "origin", "crossOrigin", "topOrigin"];

enum FieldValue {
    Str(String),
    Bool(bool),
    Other,
}

impl FieldValue {
    fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s),
            Self::Bool(_) | Self::Other => None,
        }
    }

    fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            Self::Str(_) | Self::Other => None,
        }
    }
}

struct FieldValueVisitor;

impl<'de> Visitor<'de> for FieldValueVisitor {
    type Value = FieldValue;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
        Ok(FieldValue::Str(v.to_owned()))
    }

    fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
        Ok(FieldValue::Str(v))
    }

    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> {
        Ok(FieldValue::Bool(v))
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
        Ok(FieldValue::Other)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
        Ok(FieldValue::Other)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
        Ok(FieldValue::Other)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(FieldValue::Other)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<ValidatedDiscard>()?.is_some() {}
        Ok(FieldValue::Other)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_key::<ValidatedDiscard>()?.is_some() {
            map.next_value::<ValidatedDiscard>()?;
        }
        Ok(FieldValue::Other)
    }
}

impl<'de> serde::Deserialize<'de> for FieldValue {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(FieldValueVisitor)
    }
}

#[derive(Default)]
struct ClientDataObject {
    keys: Vec<String>,
    ceremony_type: Option<FieldValue>,
    origin: Option<FieldValue>,
    challenge: Option<FieldValue>,
    cross_origin: Option<FieldValue>,
    has_top_origin: bool,
}

/// Verify `clientDataJSON` for a registration ceremony at `rp` and return the
/// decoded challenge bytes echoed by the browser.
pub(crate) fn parse_client_data(raw: &[u8], rp: &RelyingParty) -> Result<Vec<u8>, WebAuthnError> {
    if raw.is_empty() || raw.len() > MAX_CLIENT_DATA_JSON {
        return Err(WebAuthnError::ClientData(format!("size {}", raw.len())));
    }

    let text = std::str::from_utf8(raw)
        .map_err(|err| WebAuthnError::ClientData(format!("invalid UTF-8: {err}")))?;

    let members = parse_strict_object(text)?;
    reject_case_variants(&members.keys)?;
    check_ceremony(&members, rp, CREATE_TYPE)?;
    echoed_challenge(&members)
}

fn parse_strict_object(text: &str) -> Result<ClientDataObject, WebAuthnError> {
    let mut de = serde_json::Deserializer::from_str(text);
    let members = serde::Deserializer::deserialize_map(&mut de, StrictObjectVisitor)
        .map_err(|err| WebAuthnError::ClientData(err.to_string()))?;
    de.end()
        .map_err(|_| WebAuthnError::ClientData("trailing data".to_owned()))?;
    Ok(members)
}

struct StrictObjectVisitor;

impl<'de> Visitor<'de> for StrictObjectVisitor {
    type Value = ClientDataObject;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut out = ClientDataObject::default();
        while let Some(key) = map.next_key::<String>()? {
            if out.keys.iter().any(|seen| seen == &key) {
                return Err(de::Error::custom(format!("duplicate key: {key:?}")));
            }
            match key.as_str() {
                "type" => out.ceremony_type = Some(map.next_value()?),
                "origin" => out.origin = Some(map.next_value()?),
                "challenge" => out.challenge = Some(map.next_value()?),
                "crossOrigin" => out.cross_origin = Some(map.next_value()?),
                "topOrigin" => {
                    map.next_value::<ValidatedDiscard>()?;
                    out.has_top_origin = true;
                }
                _ => {
                    map.next_value::<ValidatedDiscard>()?;
                }
            }
            out.keys.push(key);
        }
        Ok(out)
    }
}

fn reject_case_variants(keys: &[String]) -> Result<(), WebAuthnError> {
    for name in keys {
        for checked in CHECKED_MEMBERS {
            if name != checked && name.eq_ignore_ascii_case(checked) {
                return Err(WebAuthnError::ClientData(format!(
                    "member name differs from a checked member only in case: {name:?}"
                )));
            }
        }
        // Unicode case folding check matching Go strings.EqualFold for non-ASCII variants
        // (e.g. Kelvin sign K vs k, long s ſ vs s).
        for checked in CHECKED_MEMBERS {
            if name != checked && unicode_eq_fold(name, checked) {
                return Err(WebAuthnError::ClientData(format!(
                    "member name differs from a checked member only in case: {name:?}"
                )));
            }
        }
    }
    Ok(())
}

fn unicode_eq_fold(a: &str, b: &str) -> bool {
    let mut ai = a.chars().flat_map(char::to_lowercase);
    let mut bi = b.chars().flat_map(char::to_lowercase);
    loop {
        match (ai.next(), bi.next()) {
            (Some(ac), Some(bc)) if ac == bc => {}
            (None, None) => return true,
            _ => return false,
        }
    }
}

fn check_ceremony(
    members: &ClientDataObject,
    rp: &RelyingParty,
    want_type: &str,
) -> Result<(), WebAuthnError> {
    let typ = required_string(members.ceremony_type.as_ref(), "type")?;
    if typ != want_type {
        return Err(WebAuthnError::ClientData(format!(
            "wrong ceremony type: {typ:?}"
        )));
    }

    let origin = required_string(members.origin.as_ref(), "origin")?;
    if origin.as_bytes().ct_eq(rp.origin.as_bytes()).unwrap_u8() != 1 {
        return Err(WebAuthnError::ClientData(format!(
            "origin is not the relying party's: {origin:?}"
        )));
    }

    reject_cross_origin(members)
}

fn echoed_challenge(members: &ClientDataObject) -> Result<Vec<u8>, WebAuthnError> {
    let encoded = required_string(members.challenge.as_ref(), "challenge")?;
    let challenge = decode_base64url(encoded)
        .map_err(|err| WebAuthnError::ClientData(format!("challenge: {err}")))?;
    if challenge.is_empty() {
        return Err(WebAuthnError::ClientData("empty challenge".to_owned()));
    }
    Ok(challenge)
}

fn required_string<'a>(val: Option<&'a FieldValue>, name: &str) -> Result<&'a str, WebAuthnError> {
    let val = val.ok_or_else(|| WebAuthnError::ClientData(format!("missing member: {name:?}")))?;
    val.as_str()
        .ok_or_else(|| WebAuthnError::ClientData(format!("{name:?}: not a string")))
}

fn reject_cross_origin(members: &ClientDataObject) -> Result<(), WebAuthnError> {
    if let Some(val) = &members.cross_origin {
        let Some(cross) = val.as_bool() else {
            return Err(WebAuthnError::ClientData(
                "crossOrigin: not a boolean".to_owned(),
            ));
        };
        if cross {
            return Err(WebAuthnError::ClientData(
                "cross-origin ceremony is not accepted".to_owned(),
            ));
        }
    }
    if members.has_top_origin {
        return Err(WebAuthnError::ClientData(
            "cross-origin ceremony is not accepted".to_owned(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use authsu_input::RelyingParty;

    use super::parse_client_data;

    fn rp() -> RelyingParty {
        RelyingParty {
            id: "app.susu.dev".to_owned(),
            origin: "https://app.susu.dev".to_owned(),
        }
    }

    #[test]
    fn accepts_valid_create_client_data() {
        let raw = br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","crossOrigin":false,"extra":[1,{"k":"v"}]}"#;
        assert_eq!(parse_client_data(raw, &rp()), Ok(vec![1, 2, 3]));
    }

    #[test]
    fn rejects_invalid_client_data_variants() {
        let cases: &[&[u8]] = &[
            b"",
            b"[]",
            br#"{"type":"webauthn.get","challenge":"AQID","origin":"https://app.susu.dev"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://evil.example"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","ORIGIN":"https://evil.example"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","origin":"https://app.susu.dev"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","crossOrigin":true}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","crossOrigin":"false"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","crossOrigin":null}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","crossOrigin":0}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","crossOrigin":{}}"#,
            br#"{"type":123,"challenge":"AQID","origin":"https://app.susu.dev"}"#,
            br#"{"type":"webauthn.create","challenge":[],"origin":"https://app.susu.dev"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":{"a":1}}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","topOrigin":"https://evil.example"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","ext":"\uDC00"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","ext":1e999}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev","ext":[1,"\uD800"]}"#,
            br#"{"type":"webauthn.create","challenge":"","origin":"https://app.susu.dev"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID=","origin":"https://app.susu.dev"}"#,
            br#"{"type":"webauthn.create","challenge":"AQID","origin":"https://app.susu.dev"} {}"#,
        ];
        for raw in cases {
            assert!(
                parse_client_data(raw, &rp()).is_err(),
                "expected rejection for {}",
                String::from_utf8_lossy(raw)
            );
        }
    }
}
