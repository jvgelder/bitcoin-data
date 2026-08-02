use std::path::Path;

fn main() {
    // The standalone codec and serving harnesses reuse this build script.
    let schema = Path::new(env!("CARGO_MANIFEST_DIR")).join(
        if env!("CARGO_PKG_NAME") == "btc-data-server" {
            "schema"
        } else {
            "../../server/schema"
        },
    );
    let file = schema.join("light.capnp");
    println!("cargo:rerun-if-changed={}", file.display());
    capnpc::CompilerCommand::new()
        .src_prefix(&schema)
        .file(&file)
        .run()
        .expect("capnp public light schema compilation failed");
}
