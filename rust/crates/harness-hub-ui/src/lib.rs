//! The Harness Hub window, drawn natively. It is a client of `src/harness-hub/server.js` and shows the
//! same chats and helpers as the browser page in `src/harness-hub/page/`.

pub mod canvas;
pub mod client;
mod icon;
pub mod layout;
pub mod manager;
pub mod new_look;
pub mod shell;
pub mod state;
pub mod theme;
