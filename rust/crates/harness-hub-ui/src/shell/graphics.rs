//! Which graphics interface and card draw the window, for both programs.

use eframe::egui_wgpu::{WgpuConfiguration, WgpuSetup};
use eframe::wgpu::{self, Backends, DeviceType, Dx12Compiler, PowerPreference};
use std::io::Write as _;
use std::sync::Arc;

/// One try to open the window. A failed one leaves nothing behind, so the next can follow.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Attempt {
    /// `None` keeps what `WGPU_BACKEND` or eframe chooses.
    pub backends: Option<Backends>,
    pub card: Card,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Card {
    /// What wgpu takes by itself.
    Any,
    /// A real one.
    Hardware,
    /// One that the processor imitates. It works everywhere, but it is slow.
    Software,
}

const fn on_windows(backends: Backends, card: Card) -> Attempt {
    Attempt {
        backends: Some(backends),
        card,
    }
}

/// One interface at a time, because loading two drivers doubles the memory.
///
/// Direct3D 12 comes first on Windows. The system puts windows together with it, while windows drawn through Vulkan
/// flicker with many drivers, above all on Intel. Vulkan starts a little faster, which isn't worth that.
const WINDOWS_ATTEMPTS: &[Attempt] = &[
    on_windows(Backends::DX12, Card::Hardware),
    on_windows(Backends::VULKAN, Card::Hardware),
    on_windows(Backends::GL, Card::Hardware),
    on_windows(Backends::DX12, Card::Software),
];

const ONLY_ATTEMPT: &[Attempt] = &[Attempt {
    backends: None,
    card: Card::Any,
}];

pub(crate) fn attempts(chosen_by_env: bool) -> &'static [Attempt] {
    if cfg!(windows) && !chosen_by_env {
        WINDOWS_ATTEMPTS
    } else {
        ONLY_ATTEMPT
    }
}

/// The attempts for this start. `WGPU_BACKEND` turns the order above off.
pub(crate) fn attempts_from_env() -> &'static [Attempt] {
    attempts(Backends::from_env().is_some())
}

pub(crate) fn options(attempt: Attempt) -> WgpuConfiguration {
    let mut options = WgpuConfiguration::default();
    if let WgpuSetup::CreateNew(setup) = &mut options.wgpu_setup {
        if let Some(backends) = attempt.backends {
            setup.instance_descriptor.backends = backends;
        }
        // Left alone, wgpu loads any dxcompiler.dll that it finds on the PATH. Windows brings this compiler along.
        setup
            .instance_descriptor
            .backend_options
            .dx12
            .shader_compiler = Dx12Compiler::from_env().unwrap_or(Dx12Compiler::Fxc);
        setup.power_preference = PowerPreference::from_env().unwrap_or(PowerPreference::LowPower);
        if attempt.card != Card::Any {
            let card = attempt.card;
            let preference = setup.power_preference;
            setup.native_adapter_selector = Some(Arc::new(move |adapters, surface| {
                adapters
                    .iter()
                    .filter(|adapter| {
                        surface.is_none_or(|surface| adapter.is_surface_supported(surface))
                    })
                    .filter_map(|adapter| {
                        Some((
                            rank(adapter.get_info().device_type, card, preference)?,
                            adapter,
                        ))
                    })
                    .min_by_key(|(rank, _)| *rank)
                    .map(|(_, adapter)| adapter.clone())
                    .ok_or_else(|| "no graphics card for this interface".to_string())
            }));
        }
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

/// The order in which wgpu itself takes cards, but only those of the wanted kind.
fn rank(device: DeviceType, card: Card, preference: PowerPreference) -> Option<u8> {
    if (device == DeviceType::Cpu) != (card == Card::Software) {
        return None;
    }
    let prefers_integrated = preference == PowerPreference::LowPower;
    match device {
        DeviceType::IntegratedGpu => Some(if prefers_integrated { 0 } else { 1 }),
        DeviceType::DiscreteGpu => Some(if prefers_integrated { 1 } else { 0 }),
        DeviceType::Other => Some(2),
        DeviceType::VirtualGpu => Some(3),
        DeviceType::Cpu => Some(4),
    }
}

/// Says on stderr what draws the window. The hub keeps that text for `agent-hub doctor`, because a picture that flickers
/// on one computer only can't be explained without it. Keep the wording equal to `readWindowGraphics` in
/// `src/harness-hub/window-log.js`.
pub(crate) fn report(cc: &eframe::CreationContext<'_>) {
    if let Some(render_state) = &cc.wgpu_render_state {
        say(&summary(&render_state.adapter.get_info()));
    }
}

/// Says why an attempt found no usable card, in the same place.
pub(crate) fn report_failure(attempt: Attempt, error: &eframe::Error) {
    let interface = attempt
        .backends
        .map_or_else(|| "the chosen interface".to_string(), |b| format!("{b:?}"));
    say(&format!("graphics failed with {interface}: {error}"));
}

/// `eprintln!` would end the program when the disk with the log is full.
fn say(line: &str) {
    let _ = writeln!(std::io::stderr(), "{line}");
}

fn summary(info: &wgpu::AdapterInfo) -> String {
    let interface = match info.backend {
        wgpu::Backend::Dx12 => "Direct3D 12",
        wgpu::Backend::Vulkan => "Vulkan",
        wgpu::Backend::Gl => "OpenGL",
        wgpu::Backend::Metal => "Metal",
        _ => "another interface",
    };
    let driver = [info.driver.trim(), info.driver_info.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let driver = if driver.is_empty() {
        "unknown"
    } else {
        &driver
    };
    let software = if info.device_type == DeviceType::Cpu {
        ", without a graphics card"
    } else {
        ""
    };
    format!(
        "graphics: {} through {interface}, driver {driver}{software}",
        info.name.trim()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_tries_direct3d_first_and_software_last() {
        let tries = attempts(false);
        if cfg!(windows) {
            assert_eq!(
                tries,
                &[
                    on_windows(Backends::DX12, Card::Hardware),
                    on_windows(Backends::VULKAN, Card::Hardware),
                    on_windows(Backends::GL, Card::Hardware),
                    on_windows(Backends::DX12, Card::Software),
                ],
                "Vulkan flickers on some cards, so it is only the way out, and every real card beats an imitated one"
            );
        } else {
            assert_eq!(tries.len(), 1);
        }
        assert_eq!(
            attempts(true),
            &[Attempt {
                backends: None,
                card: Card::Any
            }],
            "WGPU_BACKEND keeps eframe's own choice"
        );
    }

    #[test]
    fn options_load_one_interface_and_save_memory() {
        let WgpuSetup::CreateNew(setup) =
            options(on_windows(Backends::DX12, Card::Hardware)).wgpu_setup
        else {
            panic!("eframe must create the graphics device itself");
        };
        if PowerPreference::from_env().is_none() {
            assert_eq!(setup.power_preference, PowerPreference::LowPower);
        }
        assert_eq!(
            setup.instance_descriptor.backends,
            Backends::DX12,
            "two backends at once double the memory use"
        );
        if Dx12Compiler::from_env().is_none() {
            assert!(
                matches!(
                    setup
                        .instance_descriptor
                        .backend_options
                        .dx12
                        .shader_compiler,
                    Dx12Compiler::Fxc
                ),
                "no program library from the PATH"
            );
        }
        assert!(setup.native_adapter_selector.is_some());
    }

    #[test]
    fn real_and_imitated_cards_are_never_taken_for_each_other() {
        let real = [
            DeviceType::IntegratedGpu,
            DeviceType::DiscreteGpu,
            DeviceType::VirtualGpu,
            DeviceType::Other,
        ];
        for preference in [PowerPreference::LowPower, PowerPreference::HighPerformance] {
            assert_eq!(rank(DeviceType::Cpu, Card::Hardware, preference), None);
            assert!(rank(DeviceType::Cpu, Card::Software, preference).is_some());
            for device in real {
                assert!(rank(device, Card::Hardware, preference).is_some());
                assert_eq!(
                    rank(device, Card::Software, preference),
                    None,
                    "it failed in an attempt before"
                );
            }
        }
        let WgpuSetup::CreateNew(setup) = options(ONLY_ATTEMPT[0]).wgpu_setup else {
            panic!("eframe must create the graphics device itself");
        };
        assert!(setup.native_adapter_selector.is_none(), "wgpu chooses");
    }

    #[test]
    fn the_power_preference_decides_between_two_cards() {
        let rank = |device, preference| rank(device, Card::Hardware, preference);
        let low = PowerPreference::LowPower;
        let high = PowerPreference::HighPerformance;
        assert!(rank(DeviceType::IntegratedGpu, low) < rank(DeviceType::DiscreteGpu, low));
        assert!(rank(DeviceType::DiscreteGpu, high) < rank(DeviceType::IntegratedGpu, high));
        assert!(rank(DeviceType::DiscreteGpu, low) < rank(DeviceType::Other, low));
        assert!(rank(DeviceType::Other, low) < rank(DeviceType::VirtualGpu, low));
    }

    #[test]
    fn the_summary_names_card_interface_and_driver() {
        let mut info = wgpu::AdapterInfo::new(DeviceType::IntegratedGpu, wgpu::Backend::Dx12);
        info.name = "Intel(R) Iris(R) Xe Graphics".to_string();
        info.driver = "31.0.101.5186".to_string();
        assert_eq!(
            summary(&info),
            "graphics: Intel(R) Iris(R) Xe Graphics through Direct3D 12, driver 31.0.101.5186"
        );
        let mut imitated = wgpu::AdapterInfo::new(DeviceType::Cpu, wgpu::Backend::Dx12);
        imitated.name = "Microsoft Basic Render Driver".to_string();
        assert_eq!(
            summary(&imitated),
            "graphics: Microsoft Basic Render Driver through Direct3D 12, driver unknown, without a graphics card"
        );
    }
}
