# emde

## Build (Windows)

Requires [Node.js](https://nodejs.org/) and [Rust](https://rustup.rs/).

Run `build.bat` from any folder, or double-click it. It builds the source currently checked out (it does not pull): `npm ci`, the UI, then `cargo build --release --locked`. The finished app is `target\release\emde.exe`.

If a step fails, the script names it and exits with a non-zero code.
