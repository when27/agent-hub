# Rust

Check: `cargo check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `cargo fmt --check`. Read `edition` and `rust-version` in `Cargo.toml` first.

**Traps**
- Integer overflow panics in debug builds and wraps in release. Use `checked_`, `saturating_` or `wrapping_` functions for input you do not control. `as` cuts silently (`300u32 as u8` is 44); use `u8::try_from`.
- `&text[a..b]` counts bytes and panics inside a character. `text.get(a..b)` returns an `Option`; `chars()` gives code points.
- `unwrap` is for tests and proven cases; `expect("why it holds")` documents the proof. Libraries return errors (`thiserror`), programs may use `anyhow`.
- Iterators are lazy: `map` without a consumer does nothing. `collect::<Result<Vec<_>, _>>()?` stops at the first error.
- `clone()` to please the borrow checker often hides a design problem. First try a shorter borrow, `&str` instead of `&String`, `mem::take`, or splitting the struct.
- A `MutexGuard` lives until the end of its scope: do not hold a `std` guard across `.await`, and `drop(guard)` early. `if let Some(x) = lock.lock().unwrap().get()` keeps the lock for the whole block (in edition 2024 it ends before `else`).
- `HashMap` order changes from run to run. Use `BTreeMap` or sort for stable output.
- `Rc` and `RefCell` are for one thread only. `RefCell` panics on a second mutable borrow.
- Blocking calls inside async code stop a worker thread: `tokio::task::spawn_blocking`. A dropped future stops at its last `.await`, so make each step safe to end there.
- `std::process::Command` takes arguments one by one; there is no shell and no glob.
- `PathBuf::push` with an absolute path replaces everything before it. Check paths from outside.
- Every `unsafe` block needs a `// SAFETY:` comment; edition 2024 needs `unsafe extern` and `#[unsafe(no_mangle)]`.

**By version:** 1.65 `let ... else`; 1.70 `OnceLock`; 1.75 `async fn` in traits (no `dyn`); 1.80 `LazyLock`; 1.81 `core::error::Error`; 1.85 edition 2024 and async closures; 1.88 `if let ... && let ...` chains (edition 2024 only).

**Cargo:** `cargo add name --features x`. Features add up across the whole build, so they must not exclude each other. `Cargo.lock` belongs in the repository of a program.
