//! Display-order hex for 32-byte double-SHA256 identifiers (block hashes, txids).
//!
//! Bitcoin Core RPC/REST and explorers print these byte-reversed; the workspace
//! stores consensus (internal) byte order. rust-bitcoin's `sha256d::Hash`
//! display/parse implementations perform the reversal.

use bitcoin::hashes::{sha256d, Hash};
use std::str::FromStr;

/// Internal-order bytes → display-order lowercase hex.
pub fn to_display_hex(hash: [u8; 32]) -> String {
    sha256d::Hash::from_byte_array(hash).to_string()
}

/// Display-order hex (surrounding whitespace ignored) → internal-order bytes.
pub fn from_display_hex(hex: &str) -> anyhow::Result<[u8; 32]> {
    let hash = sha256d::Hash::from_str(hex.trim()).map_err(|e| {
        anyhow::anyhow!(
            "invalid 64-char display-order hash {:?}: {e}",
            hex.chars().take(120).collect::<String>()
        )
    })?;
    Ok(hash.to_byte_array())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn genesis_round_trips_in_display_order() {
        let display = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
        let internal = from_display_hex(&format!(" {display}\n")).unwrap();
        assert_eq!(internal[0], 0x6f);
        assert_eq!(internal[31], 0x00);
        assert_eq!(to_display_hex(internal), display);
        assert!(from_display_hex(&display[1..]).is_err());
        assert!(from_display_hex(&display.replace('0', "g")).is_err());
    }
}
