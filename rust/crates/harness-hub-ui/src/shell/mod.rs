//! The window around the canvas: start-up, toolbar, chat list, inspector and closing.

mod app;
mod inspector;
mod logic;
mod sidebar;
mod style;
mod toolbar;

#[cfg(test)]
mod tests;

use crate::client::{self, Startup};
use eframe::egui_wgpu::{WgpuConfiguration, WgpuSetup};
use eframe::{egui, wgpu};
use std::sync::Arc;

const WINDOW_TITLE: &str = "Harness Hub";
const APP_ID: &str = "agent-hub-harness-hub";

/// Read the start-up line from stdin, connect and show the window until it closes.
pub fn run() -> Result<(), String> {
    let startup = {
        let mut stdin = std::io::stdin().lock();
        logic::read_startup(&mut stdin)?
    };
    let options = eframe::NativeOptions {
        viewport: window_options(&startup),
        wgpu_options: graphics_options(),
        persist_window: false,
        ..Default::default()
    };
    eframe::run_native(
        WINDOW_TITLE,
        options,
        Box::new(
            move |cc| -> Result<Box<dyn eframe::App>, Box<dyn std::error::Error + Send + Sync>> {
                let ctx = cc.egui_ctx.clone();
                style::init(&ctx);
                let (chrome_w, chrome_h, monitors, primary, scale_factor) = match cc.winit_window()
                {
                    Some(window) => {
                        let outer = window.outer_size();
                        let inner = window.inner_size();
                        let scale = window.scale_factor();
                        let chrome = if scale.is_finite() && scale > 0.0 {
                            (
                                f64::from(outer.width.saturating_sub(inner.width)) / scale,
                                f64::from(outer.height.saturating_sub(inner.height)) / scale,
                            )
                        } else {
                            (0.0, 0.0)
                        };
                        let monitors: Vec<logic::MonitorRect> = window
                            .available_monitors()
                            .filter_map(|monitor| {
                                let position = monitor.position();
                                let size = monitor.size();
                                logic::monitor_rect(
                                    position.x,
                                    position.y,
                                    size.width,
                                    size.height,
                                    monitor.scale_factor(),
                                )
                            })
                            .collect();
                        let primary = window.primary_monitor().and_then(|monitor| {
                            let position = monitor.position();
                            let size = monitor.size();
                            logic::monitor_rect(
                                position.x,
                                position.y,
                                size.width,
                                size.height,
                                monitor.scale_factor(),
                            )
                        });
                        (chrome.0, chrome.1, monitors, primary, scale)
                    }
                    None => (0.0, 0.0, Vec::new(), None, 1.0),
                };
                let max_texture_dimension_2d = cc
                    .wgpu_render_state
                    .as_ref()
                    .map_or(logic::DEFAULT_MAX_TEXTURE_DIMENSION_2D, |render_state| {
                        render_state.device.limits().max_texture_dimension_2d
                    });

                // The startup bounds are outer position and outer size, as the browser page reports
                // them. egui positions by outer position but sizes by inner size, so subtract the
                // chrome we just measured; dropping it again keeps the window from drifting.
                let mut pending_inner_size = None;
                let mut pending_position = None;
                if let Some(bounds) = logic::filter_bounds_for_monitors(startup.bounds, &monitors) {
                    let (width, height) = logic::limit_inner_size(
                        (bounds.w - chrome_w).max(logic::MIN_WIDTH),
                        (bounds.h - chrome_h).max(logic::MIN_HEIGHT),
                        scale_factor,
                        max_texture_dimension_2d,
                    );
                    pending_inner_size = Some(egui::vec2(width as f32, height as f32));
                } else if startup.bounds.is_some() {
                    // The saved position touches no monitor: use the default size on a known monitor.
                    let (width, height) = logic::limit_inner_size(
                        logic::DEFAULT_WIDTH,
                        logic::DEFAULT_HEIGHT,
                        scale_factor,
                        max_texture_dimension_2d,
                    );
                    pending_inner_size = Some(egui::vec2(width as f32, height as f32));
                    let monitor = primary.as_ref().or_else(|| monitors.first());
                    if let Some(monitor) = monitor {
                        let (x, y) = logic::center_in_monitor(
                            monitor,
                            logic::DEFAULT_WIDTH,
                            logic::DEFAULT_HEIGHT,
                        );
                        pending_position = Some(egui::pos2(x as f32, y as f32));
                    }
                }

                let always_on_top = startup.always_on_top;
                let wake_ctx = ctx.clone();
                let wake: Arc<dyn Fn() + Send + Sync> =
                    Arc::new(move || wake_ctx.request_repaint());
                let handle = client::start(startup, wake)?;
                Ok(Box::new(app::ShellApp::new(
                    handle,
                    pending_inner_size,
                    pending_position,
                    always_on_top,
                )))
            },
        ),
    )
    .map_err(|_| "Could not open the window.".to_string())
}

/// This window stays open all day, so memory counts more than speed. On Windows egui's default loads Vulkan
/// and DirectX together, which takes about 320 MB; DirectX alone takes less than half. OpenGL is the fallback.
/// The `WGPU_BACKEND` and `WGPU_POWER_PREF` variables still win, for a computer with a faulty driver.
fn graphics_options() -> WgpuConfiguration {
    let mut options = WgpuConfiguration::default();
    if let WgpuSetup::CreateNew(setup) = &mut options.wgpu_setup {
        if cfg!(windows) && wgpu::Backends::from_env().is_none() {
            setup.instance_descriptor.backends = wgpu::Backends::DX12 | wgpu::Backends::GL;
        }
        setup.power_preference =
            wgpu::PowerPreference::from_env().unwrap_or(wgpu::PowerPreference::LowPower);
        let describe = Arc::clone(&setup.device_descriptor);
        setup.device_descriptor = Arc::new(move |adapter| {
            let mut descriptor = describe(adapter);
            descriptor.required_limits.max_texture_dimension_2d = descriptor
                .required_limits
                .max_texture_dimension_2d
                .max(adapter.limits().max_texture_dimension_2d);
            descriptor.memory_hints = wgpu::MemoryHints::MemoryUsage;
            descriptor
        });
    }
    options
}

/// Largest first window in points. Its graphics surface is made before the real limit and the screen's
/// scale are known: 4096 points are still 16,384 pixels at 400%. The saved size follows right after.
const MAX_FIRST_SIZE: u32 = 4096;

fn window_options(startup: &Startup) -> egui::ViewportBuilder {
    let mut builder = egui::ViewportBuilder::default()
        .with_title(WINDOW_TITLE)
        .with_app_id(APP_ID)
        .with_min_inner_size(egui::vec2(
            logic::MIN_WIDTH as f32,
            logic::MIN_HEIGHT as f32,
        ))
        .with_inner_size(egui::vec2(
            logic::DEFAULT_WIDTH as f32,
            logic::DEFAULT_HEIGHT as f32,
        ))
        .with_window_level(if startup.always_on_top {
            egui::WindowLevel::AlwaysOnTop
        } else {
            egui::WindowLevel::Normal
        });
    if let Some(bounds) = startup.bounds {
        let (width, height) = logic::limit_inner_size(bounds.w, bounds.h, 1.0, MAX_FIRST_SIZE);
        builder = builder
            .with_inner_size(egui::vec2(width as f32, height as f32))
            .with_position(egui::pos2(bounds.x as f32, bounds.y as f32));
    }
    builder
}
