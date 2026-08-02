fn main() {
    println!("cargo:rerun-if-changed=schema/stored_light.capnp");
    capnpc::CompilerCommand::new()
        .src_prefix("schema")
        .file("schema/stored_light.capnp")
        .run()
        .expect("capnp stored light schema compilation failed");
}
