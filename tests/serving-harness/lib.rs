//! Production serving, storage readers, policy, and Cap'n Proto codecs, without RocksDB or IPC.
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
#[path = "../../server/src/encoding/range.rs"]
pub mod range;
#[path = "../../server/src/encoding/capnp.rs"]
pub mod wire_capnp;
pub mod encoding {
    pub use crate::{fingerprints, range, wire_capnp as capnp};
}
#[path = "../../server/src/archive_limits.rs"]
pub mod archive_limits;
#[path = "../../server/src/archive_reader/mod.rs"]
pub mod archive_reader;
#[cfg(test)]
#[path = "../../indexer/src/deferred_tweak.rs"]
mod deferred_tweak;
#[cfg(test)]
#[path = "../../indexer/src/p2tr_indexer.rs"]
pub mod p2tr_indexer;
#[path = "../../server/src/policy.rs"]
pub mod policy;
#[path = "../../server/src/spentness.rs"]
pub mod spentness;
pub const RANGE_MAGIC: &[u8; 4] = b"BDSR";
// Serving tests use production routes with an inert optional-mempool router.
pub mod mempool {
    pub struct MempoolService;
    impl MempoolService {
        pub fn start_refresh(self: &std::sync::Arc<Self>) {}
    }
    pub mod templates {
        pub fn router(_: std::sync::Arc<super::MempoolService>) -> axum::Router {
            axum::Router::new()
        }
    }
}
#[path = "../../server/src/routes.rs"]
pub mod routes;
#[cfg(test)]
#[path = "../shared_contract.rs"]
mod shared_contract;
#[cfg(test)]
#[path = "../shared_wire_input.rs"]
mod shared_wire_input;

#[cfg(test)]
#[path = "../serving_policy_contract.rs"]
mod serving_policy_contract;

#[cfg(test)]
#[path = "../../tests/support/test_dir.rs"]
mod test_support;

#[cfg(test)]
#[path = "../../tests/support/tweak.rs"]
mod test_tweak;

#[cfg(test)]
#[path = "../../tests/support/block.rs"]
mod test_block;

#[cfg(test)]
#[path = "../../tests/support/fixture_json.rs"]
mod fixture_json;

#[cfg(test)]
#[path = "../support/archive.rs"]
mod archive_fixture;
