//! The window around the canvas: start-up, toolbar, chat list, inspector and closing.

pub(crate) mod app;
pub(crate) mod changelog;
mod inspector;
pub(crate) mod logic;
pub(crate) mod presets;
pub(crate) mod settings;
mod shortcuts;
pub(crate) mod sidebar;
pub(crate) mod style;
pub(crate) mod terminal;
pub(crate) mod toolbar;

#[cfg(test)]
mod tests;

use crate::{client, new_look};
use eframe::egui_wgpu::{WgpuConfiguration, WgpuSetup};
use eframe::{egui, wgpu};
use std::sync::{Arc, Mutex, OnceLock};

const WINDOW_TITLE: &str = "Harness Hub";
const APP_ID: &str = "agent-hub-harness-hub";

/// Read the start-up line from stdin, connect and show the window until it closes.
pub fn run(has_new_look: bool) -> Result<(), String> {
    let benchmark = std::env::var_os("AGENT_HUB_WINDOW_BENCH")
        .filter(|v| v == "1")
        .map(|_| std::time::Instant::now());
    let startup = {
        let mut stdin = std::io::stdin().lock();
        logic::read_startup(&mut stdin)?
    };
    if let Some(start) = benchmark {
        eprintln!("stdin ready: {} ms", start.elapsed().as_millis());
    }
    let bounds = startup.bounds;
    let always_on_top = startup.always_on_top;
    // The client opens the session and stream while the graphics device is still starting up.
    // Events that arrive before egui exists stay queued; the creation callback requests a frame
    // as soon as it installs the context.
    let wake_ctx: Arc<OnceLock<egui::Context>> = Arc::new(OnceLock::new());
    let handle = client::start(startup, deferred_wake(&wake_ctx))
        .map_err(|err| format!("Could not start the client: {err}"))?;
    let handle = Arc::new(Mutex::new(Some(handle)));
    for &backends in backend_attempts(wgpu::Backends::from_env().is_some()) {
        let mut graphics = graphics_options(backends);
        // Opt-in throughput measurement only. Normal windows follow the monitor refresh rate.
        if benchmark.is_some()
            && std::env::var_os("AGENT_HUB_WINDOW_UNCAPPED").is_some_and(|v| v == "1")
        {
            graphics.surface.present_mode = wgpu::PresentMode::AutoNoVsync;
        }
        let options = eframe::NativeOptions {
            viewport: window_options(bounds, always_on_top),
            wgpu_options: graphics,
            persist_window: false,
            ..Default::default()
        };
        let wake_ctx = Arc::clone(&wake_ctx);
        let slot = Arc::clone(&handle);
        let result = eframe::run_native(
            WINDOW_TITLE,
            options,
            Box::new(move |cc| {
                let handle = slot
                    .lock()
                    .ok()
                    .and_then(|mut slot| slot.take())
                    .ok_or("Could not start the window.")?;
                Ok(create_app(
                    cc,
                    handle,
                    bounds,
                    always_on_top,
                    benchmark,
                    &wake_ctx,
                    has_new_look,
                ))
            }),
        );
        if result.is_ok() {
            return Ok(());
        }
        // The window was created and failed later: another backend would not help.
        if handle.lock().map_or(true, |slot| slot.is_none()) {
            break;
        }
    }
    Err("Could not open the window.".to_string())
}

/// Loading one Windows driver at a time saves memory. Respect WGPU_BACKEND when set.
pub(crate) fn backend_attempts(chosen_by_env: bool) -> &'static [Option<wgpu::Backends>] {
    use wgpu::Backends;
    if cfg!(windows) && !chosen_by_env {
        &[
            Some(Backends::VULKAN),
            Some(Backends::DX12),
            Some(Backends::GL),
        ]
    } else {
        &[None]
    }
}

fn create_app(
    cc: &eframe::CreationContext<'_>,
    handle: client::ClientHandle,
    bounds: Option<client::WindowBounds>,
    always_on_top: bool,
    benchmark: Option<std::time::Instant>,
    wake_ctx: &OnceLock<egui::Context>,
    has_new_look: bool,
) -> Box<dyn eframe::App> {
    if let Some(start) = benchmark {
        eprintln!("graphics ready: {} ms", start.elapsed().as_millis());
    }
    let ctx = cc.egui_ctx.clone();
    let _ = wake_ctx.set(ctx.clone());
    ctx.request_repaint();
    if has_new_look {
        new_look::init(&ctx);
        new_look::motion::follow_system(&ctx);
    } else {
        style::init(&ctx);
    }
    let (chrome_w, chrome_h, monitors, primary, scale_factor) = match cc.winit_window() {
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
    let pending_inner_size;
    let mut pending_position = None;
    if let Some(bounds) = logic::filter_bounds_for_monitors(bounds, &monitors) {
        let (width, height) = logic::limit_inner_size(
            (bounds.w - chrome_w).max(logic::MIN_WIDTH),
            (bounds.h - chrome_h).max(logic::MIN_HEIGHT),
            scale_factor,
            max_texture_dimension_2d,
        );
        pending_inner_size = Some(egui::vec2(width as f32, height as f32));
    } else {
        // Fit first launch and a missing saved monitor on the current desktop.
        let monitor = primary.as_ref().or_else(|| monitors.first());
        let (w, h) = logic::first_inner_size(monitor, chrome_w, chrome_h);
        let (width, height) = logic::limit_inner_size(w, h, scale_factor, max_texture_dimension_2d);
        pending_inner_size = Some(egui::vec2(width as f32, height as f32));
        if let Some(monitor) = monitor {
            let (x, y) = logic::center_in_monitor(monitor, width + chrome_w, height + chrome_h);
            pending_position = Some(egui::pos2(x as f32, y as f32));
        }
    }

    let mut app = app::ShellApp::new(handle, pending_inner_size, pending_position, always_on_top);
    if has_new_look {
        return Box::new(new_look::Window::new(app));
    }
    app.benchmark = benchmark.map(app::Benchmark::new);
    Box::new(app)
}

pub(crate) fn deferred_wake(ctx: &Arc<OnceLock<egui::Context>>) -> Arc<dyn Fn() + Send + Sync> {
    let ctx = Arc::clone(ctx);
    Arc::new(move || {
        if let Some(ctx) = ctx.get() {
            ctx.request_repaint();
        }
    })
}

pub(crate) fn graphics_options(backends: Option<wgpu::Backends>) -> WgpuConfiguration {
    let mut options = WgpuConfiguration::default();
    if let WgpuSetup::CreateNew(setup) = &mut options.wgpu_setup {
        if let Some(backends) = backends {
            setup.instance_descriptor.backends = backends;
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

/// Largest first window size in points. The surface is made before the real texture limit and the
/// screen scale are known: 2048 points stay within 8,192 pixels even at 400% scaling. The saved
/// bounds are then clamped by [`logic::limit_inner_size`] once the window and monitor exist.
const MAX_FIRST_SIZE: u32 = 2048;

fn window_options(
    bounds: Option<client::WindowBounds>,
    always_on_top: bool,
) -> egui::ViewportBuilder {
    let mut builder = window_builder(
        WINDOW_TITLE,
        APP_ID,
        (logic::DEFAULT_WIDTH as f32, logic::DEFAULT_HEIGHT as f32),
        (logic::MIN_WIDTH as f32, logic::MIN_HEIGHT as f32),
    )
    .with_window_level(if always_on_top {
        egui::WindowLevel::AlwaysOnTop
    } else {
        egui::WindowLevel::Normal
    });
    if let Some(bounds) = bounds {
        let (width, height) = logic::limit_inner_size(bounds.w, bounds.h, 1.0, MAX_FIRST_SIZE);
        builder = builder
            .with_inner_size(egui::vec2(width as f32, height as f32))
            .with_position(egui::pos2(bounds.x as f32, bounds.y as f32));
    }
    builder
}

pub(crate) fn window_builder(
    title: &str,
    app_id: &str,
    inner: (f32, f32),
    min: (f32, f32),
) -> egui::ViewportBuilder {
    egui::ViewportBuilder::default()
        .with_title(title)
        .with_icon(window_icon())
        .with_app_id(app_id)
        .with_min_inner_size(egui::vec2(min.0, min.1))
        .with_inner_size(egui::vec2(inner.0, inner.1))
}

/// The three connected cards of the browser's logo.
pub(crate) fn window_icon() -> egui::IconData {
    egui::IconData {
        rgba: crate::icon::rgba(64),
        width: 64,
        height: 64,
    }
}
