//! HTTP LightBlock serving, caching, and optional mempool support.
pub mod archive_limits;

pub mod archive_reader;
pub mod block_proxy;
pub mod encoding;
pub mod light_capnp {
    include!(concat!(env!("OUT_DIR"), "/light_capnp.rs"));
}
pub mod mempool;
pub mod model;
pub mod policy;
mod routes;
pub use routes::{serve, ServerConfig};
#[cfg(feature = "indexer")]
pub mod live_archive;
pub mod spentness;

pub const RANGE_MAGIC: &[u8; 4] = b"BDSR";

#[cfg(test)]
#[path = "../../tests/shared_contract.rs"]
mod shared_contract;
#[cfg(test)]
#[path = "../../tests/shared_wire_input.rs"]
mod shared_wire_input;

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
#[path = "../../tests/support/archive.rs"]
mod archive_fixture;
