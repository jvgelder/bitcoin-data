//! Silent Payment compressed scan-point representation.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TxTweak([u8; 33]);

impl serde::Serialize for TxTweak {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&hex::encode(self.0))
    }
}

impl TxTweak {
    pub const fn as_bytes(&self) -> &[u8; 33] {
        &self.0
    }
}

impl From<[u8; 33]> for TxTweak {
    fn from(bytes: [u8; 33]) -> Self {
        Self(bytes)
    }
}

impl From<TxTweak> for [u8; 33] {
    fn from(value: TxTweak) -> Self {
        value.0
    }
}

impl AsRef<[u8]> for TxTweak {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}
