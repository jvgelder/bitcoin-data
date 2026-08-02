//! Strict helpers for the independent shared JSON test oracle.
use serde_json::Value;
pub(crate) fn n(v: &Value, field: &str) -> u64 {
    v[field].as_u64().unwrap()
}
pub(crate) fn bytes(v: &Value, field: &str) -> Vec<u8> {
    hex::decode(v[field].as_str().unwrap()).unwrap()
}
pub(crate) fn array<const N: usize>(v: &Value, field: &str) -> [u8; N] {
    bytes(v, field).try_into().unwrap()
}
pub(crate) fn rows<'a>(v: &'a Value, field: &str) -> &'a [Value] {
    v[field].as_array().unwrap()
}
