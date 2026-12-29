//! Made by `dev/cut-icons.js`. The page has the same names in `src/harness-hub/page/new-look/icons.css`.

use super::theme::Icon;

pub const CROWN: Icon = Icon::fill("\u{e616}");
pub const BOOK: Icon = Icon::fill("\u{e0e6}");
pub const ROUTE: Icon = Icon::fill("\u{e39c}");
pub const HAMMER: Icon = Icon::fill("\u{e80e}");
pub const MAGNIFIER: Icon = Icon::fill("\u{e30c}");
pub const FLASK: Icon = Icon::fill("\u{e79e}");
pub const MERGE: Icon = Icon::fill("\u{e280}");
pub const BROOM: Icon = Icon::fill("\u{ec54}");
pub const COMPASS: Icon = Icon::fill("\u{e1c8}");
pub const CHECKLIST: Icon = Icon::fill("\u{eadc}");
pub const GAVEL: Icon = Icon::fill("\u{ea32}");
pub const WORKING: Icon = Icon::fill("\u{e12a}");
pub const DONE: Icon = Icon::fill("\u{e184}");
pub const FAILED: Icon = Icon::fill("\u{e4e4}");
pub const TIMEOUT: Icon = Icon::fill("\u{e2b8}");
pub const CANCELLED: Icon = Icon::fill("\u{e4f8}");
pub const STOPPED: Icon = Icon::fill("\u{e46e}");
pub const CLOSED: Icon = Icon::fill("\u{e00c}");
pub const UNKNOWN: Icon = Icon::fill("\u{e3e8}");
pub const SPARK: Icon = Icon::fill("\u{e6a2}");
pub const MARK: Icon = Icon::fill("\u{e67c}");
pub const PINNED: Icon = Icon::fill("\u{e3e2}");
pub const USERS_OPEN: Icon = Icon::fill("\u{e68e}");
pub const PUZZLE_OPEN: Icon = Icon::fill("\u{e596}");
pub const SKILLS_OPEN: Icon = Icon::fill("\u{e62c}");
pub const TOOLS_OPEN: Icon = Icon::fill("\u{eca0}");
pub const INDEXES_OPEN: Icon = Icon::fill("\u{e1de}");
pub const REA_OPEN: Icon = Icon::fill("\u{ec7a}");
pub const TERMINAL_OPEN: Icon = Icon::fill("\u{eae8}");
pub const SCROLL_OPEN: Icon = Icon::fill("\u{eb7a}");
pub const GEAR_OPEN: Icon = Icon::fill("\u{e272}");
pub const WRENCH_OPEN: Icon = Icon::fill("\u{e5d4}");
pub const IDLE: Icon = Icon::bold("\u{e18a}");
pub const TREE: Icon = Icon::bold("\u{e67c}");
pub const USERS: Icon = Icon::bold("\u{e68e}");
pub const PUZZLE: Icon = Icon::bold("\u{e596}");
pub const SKILLS: Icon = Icon::bold("\u{e62c}");
pub const TOOLS: Icon = Icon::bold("\u{eca0}");
pub const INDEXES: Icon = Icon::bold("\u{e1de}");
pub const REA: Icon = Icon::bold("\u{ec7a}");
pub const TROPHY: Icon = Icon::bold("\u{e67e}");
pub const FILE: Icon = Icon::bold("\u{e23a}");
pub const TRASH: Icon = Icon::bold("\u{e4a6}");
pub const OFFLINE: Icon = Icon::bold("\u{eb56}");
pub const TERMINAL: Icon = Icon::bold("\u{eae8}");
pub const SCROLL: Icon = Icon::bold("\u{eb7a}");
pub const GEAR: Icon = Icon::bold("\u{e272}");
pub const WRENCH: Icon = Icon::bold("\u{e5d4}");
pub const WINDOW: Icon = Icon::bold("\u{e5da}");
pub const CLOSE: Icon = Icon::bold("\u{e4f6}");
pub const COPY: Icon = Icon::bold("\u{e1ca}");
pub const CHECK: Icon = Icon::bold("\u{e182}");
pub const SEARCH: Icon = Icon::bold("\u{e30c}");
pub const CARET_DOWN: Icon = Icon::bold("\u{e136}");
pub const CARET_LEFT: Icon = Icon::bold("\u{e138}");
pub const CARET_RIGHT: Icon = Icon::bold("\u{e13a}");
pub const CARET_UP: Icon = Icon::bold("\u{e13c}");
pub const PARENT: Icon = Icon::bold("\u{e08e}");
pub const LOCATE: Icon = Icon::bold("\u{e1d6}");
pub const UPDATE: Icon = Icon::bold("\u{e030}");
pub const SIDEBAR: Icon = Icon::bold("\u{ec24}");
pub const CLEAR: Icon = Icon::bold("\u{e21e}");
pub const ARRANGE: Icon = Icon::bold("\u{e464}");
pub const FIT: Icon = Icon::bold("\u{e1d0}");
pub const PLUS: Icon = Icon::bold("\u{e3d4}");
pub const MINUS: Icon = Icon::bold("\u{e32a}");
pub const KEYBOARD: Icon = Icon::bold("\u{e2d8}");
pub const EYE: Icon = Icon::bold("\u{e220}");
pub const REFRESH: Icon = Icon::bold("\u{e036}");
pub const RESET: Icon = Icon::bold("\u{e038}");
pub const PIN: Icon = Icon::bold("\u{e3e2}");
pub const HIGHLIGHT: Icon = Icon::bold("\u{ec76}");
pub const FOLDER: Icon = Icon::bold("\u{e24a}");
pub const LATEST: Icon = Icon::bold("\u{e03e}");

/// Every icon with its name.
pub const ALL: [(&str, Icon); 74] = [
    ("crown", CROWN),
    ("book", BOOK),
    ("route", ROUTE),
    ("hammer", HAMMER),
    ("magnifier", MAGNIFIER),
    ("flask", FLASK),
    ("merge", MERGE),
    ("broom", BROOM),
    ("compass", COMPASS),
    ("checklist", CHECKLIST),
    ("gavel", GAVEL),
    ("working", WORKING),
    ("done", DONE),
    ("failed", FAILED),
    ("timeout", TIMEOUT),
    ("cancelled", CANCELLED),
    ("stopped", STOPPED),
    ("closed", CLOSED),
    ("unknown", UNKNOWN),
    ("spark", SPARK),
    ("mark", MARK),
    ("pinned", PINNED),
    ("users-open", USERS_OPEN),
    ("puzzle-open", PUZZLE_OPEN),
    ("skills-open", SKILLS_OPEN),
    ("tools-open", TOOLS_OPEN),
    ("indexes-open", INDEXES_OPEN),
    ("rea-open", REA_OPEN),
    ("terminal-open", TERMINAL_OPEN),
    ("scroll-open", SCROLL_OPEN),
    ("gear-open", GEAR_OPEN),
    ("wrench-open", WRENCH_OPEN),
    ("idle", IDLE),
    ("tree", TREE),
    ("users", USERS),
    ("puzzle", PUZZLE),
    ("skills", SKILLS),
    ("tools", TOOLS),
    ("indexes", INDEXES),
    ("rea", REA),
    ("trophy", TROPHY),
    ("file", FILE),
    ("trash", TRASH),
    ("offline", OFFLINE),
    ("terminal", TERMINAL),
    ("scroll", SCROLL),
    ("gear", GEAR),
    ("wrench", WRENCH),
    ("window", WINDOW),
    ("close", CLOSE),
    ("copy", COPY),
    ("check", CHECK),
    ("search", SEARCH),
    ("caret-down", CARET_DOWN),
    ("caret-left", CARET_LEFT),
    ("caret-right", CARET_RIGHT),
    ("caret-up", CARET_UP),
    ("parent", PARENT),
    ("locate", LOCATE),
    ("update", UPDATE),
    ("sidebar", SIDEBAR),
    ("clear", CLEAR),
    ("arrange", ARRANGE),
    ("fit", FIT),
    ("plus", PLUS),
    ("minus", MINUS),
    ("keyboard", KEYBOARD),
    ("eye", EYE),
    ("refresh", REFRESH),
    ("reset", RESET),
    ("pin", PIN),
    ("highlight", HIGHLIGHT),
    ("folder", FOLDER),
    ("latest", LATEST),
];
