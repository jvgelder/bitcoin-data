// The harness compiles a subset of production modules via #[path]; items used
// only by modules left out of this subset are unused here.
// The production adapter imports btc_data_sources::rpc_client. This alias uses
// the exact production RPC module while avoiding unrelated native dependencies.
extern crate self as btc_data_sources;

#[path = "../../server/src/mempool/mod.rs"]
pub mod mempool;
#[path = "../../sources/src/rpc_client.rs"]
pub mod rpc_client;

#[path = "../../server/src/model/mempool_light_block.rs"]
mod mempool_light_block;
/// Mempool subset of production `model` (block types need Cap'n Proto).
pub mod model {
    pub use crate::mempool_light_block::*;
}
pub mod light_capnp {
    include!(concat!(env!("OUT_DIR"), "/light_capnp.rs"));
}
#[path = "../../server/src/encoding/tweak_points.rs"]
pub mod tweak_points;
#[path = "../../server/src/encoding/mempool.rs"]
pub mod wire_mempool;
pub mod encoding {
    pub use crate::{tweak_points, wire_mempool as mempool};
}
