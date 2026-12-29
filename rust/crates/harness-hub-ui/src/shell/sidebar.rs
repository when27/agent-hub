//! How much of the sidebar is open, and the pages it leads to.

use eframe::egui;

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Expanded,
    Icons,
    Hidden,
}
impl Mode {
    pub fn next(self) -> Self {
        match self {
            Self::Expanded => Self::Icons,
            Self::Icons => Self::Hidden,
            Self::Hidden => Self::Expanded,
        }
    }
}

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
pub enum View {
    #[default]
    Canvas,
    Presets,
    Plugins,
    Skills,
    Tools,
    Indexes,
    Rea,
    Terminal,
    Changelog,
    Settings,
}
impl View {
    pub fn title(self) -> &'static str {
        match self {
            Self::Canvas => "Canvas",
            Self::Presets => "Presets & Pipeline",
            Self::Plugins => "Plugins",
            Self::Skills => "Skills",
            Self::Tools => "Tools",
            Self::Indexes => "Indexes",
            Self::Rea => "REA",
            Self::Terminal => "Terminal",
            Self::Changelog => "Changelog",
            Self::Settings => "Settings",
        }
    }
}

pub(crate) fn program_row_id(program_id: &str) -> egui::Id {
    egui::Id::unique(("program-row", program_id))
}
