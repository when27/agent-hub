//! Types and rules shared with the Harness Hub window server (`src/harness-hub/server.js`).
//!
//! Nothing here trusts its input: like `page/model.js`, unknown messages and invalid fields are skipped
//! one by one instead of failing the whole message.

mod messages;
mod pipeline;
mod presets;
mod settings;

#[cfg(test)]
mod tests;

pub use messages::*;
pub use pipeline::*;
pub use presets::*;
pub use settings::*;

/// `WINDOW_VERSION` in `src/harness-hub/protocol.js`.
pub const WINDOW_VERSION: u32 = 2;
