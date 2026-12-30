fn main() {
    // sqlx::migrate! must also see newly added migration files.
    println!("cargo:rerun-if-changed=migrations");
    tauri_build::build()
}
