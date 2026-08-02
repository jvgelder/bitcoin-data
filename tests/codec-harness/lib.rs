//! Standalone oracle for the production server codec; no copied implementation.
#[path = "../../server/src/model/light_block.rs"]
mod light_block;
pub mod model {
    pub use crate::light_block::*;
}
pub mod light_capnp {
    include!(concat!(env!("OUT_DIR"), "/light_capnp.rs"));
}
#[path = "../../server/src/encoding/fingerprints.rs"]
pub mod fingerprints;
#[allow(dead_code)]
#[path = "../../server/src/encoding/capnp.rs"]
pub mod wire_capnp;
pub mod encoding {
    pub use crate::{fingerprints, wire_capnp as capnp};
}
#[cfg(test)]
#[path = "../support/tweak.rs"]
mod test_tweak;

#[cfg(test)]
#[path = "../support/fixture_json.rs"]
mod fixture_json;
#[cfg(test)]
#[path = "../shared_wire_input.rs"]
mod shared_wire_input;
#[test]
fn encoder_matches_all_independent_packed_fixtures() {
    let base = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/shared-v1");
    let oracle: serde_json::Value =
        serde_json::from_slice(&std::fs::read(base.join("expectations.json")).unwrap()).unwrap();
    let mut count = 0;
    for case in oracle["cases"].as_array().unwrap() {
        for block in case["blocks"].as_array().unwrap() {
            let name = format!(
                "{}-{}.capnp",
                case["name"].as_str().unwrap(),
                block["height"].as_u64().unwrap()
            );
            let packed = crate::encoding::capnp::encode_light_block(
                &shared_wire_input::expected_input(block),
            )
            .unwrap();
            assert_eq!(packed, std::fs::read(base.join(&name)).unwrap(), "{name}");
            count += 1;
        }
    }
    assert_eq!(count, 9);
}
