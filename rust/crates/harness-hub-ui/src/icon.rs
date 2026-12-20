//! The Harness Hub logo: the three connected cards from the browser page, drawn at a square size.

/// The logo as RGBA rows, top to bottom.
pub fn rgba(size: u32) -> Vec<u8> {
    if size == 0 {
        return Vec::new();
    }
    let mut bytes = Vec::with_capacity((size as usize) * (size as usize) * 4);
    for y in 0..size {
        let design_y = design_coord(y, size);
        for x in 0..size {
            bytes.extend_from_slice(&pixel(design_coord(x, size), design_y));
        }
    }
    bytes
}

/// Map a pixel centre into the 64x64 design grid, so size 64 keeps the exact original pixels.
fn design_coord(index: u32, size: u32) -> f32 {
    (index as f32 + 0.5) * 64.0 / size as f32 - 0.5
}

fn pixel(x: f32, y: f32) -> [u8; 4] {
    let card = (8.0..56.0).contains(&x)
        && ((9.0..24.0).contains(&y) || ((40.0..55.0).contains(&y) && (x < 28.0 || x >= 36.0)));
    let link = ((24.0..34.0).contains(&y) && (30.0..34.0).contains(&x))
        || ((30.0..34.0).contains(&y) && (16.0..48.0).contains(&x))
        || ((34.0..40.0).contains(&y) && ((16.0..20.0).contains(&x) || (44.0..48.0).contains(&x)));
    if card || link {
        return [246, 250, 255, 255];
    }
    let dx = ((x - 31.0).abs() - 20.0).max(0.0);
    let dy = ((y - 31.0).abs() - 20.0).max(0.0);
    if dx * dx + dy * dy > 132.0 {
        [0, 0, 0, 0]
    } else {
        [39, 83, 200, 255]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[allow(clippy::manual_range_contains)]
    fn original_64() -> [u8; 64 * 64 * 4] {
        let mut rgba = [0; 64 * 64 * 4];
        let mut i: usize = 0;
        while i < 4096 {
            let x = i % 64;
            let y = i / 64;
            let dx = x.abs_diff(31usize).saturating_sub(20);
            let dy = y.abs_diff(31usize).saturating_sub(20);
            let card = x >= 8
                && x < 56
                && ((y >= 9 && y < 24) || (y >= 40 && y < 55 && (x < 28 || x >= 36)));
            let link = (y >= 24 && y < 34 && x >= 30 && x < 34)
                || (y >= 30 && y < 34 && x >= 16 && x < 48)
                || (y >= 34 && y < 40 && ((x >= 16 && x < 20) || (x >= 44 && x < 48)));
            let color = if card || link {
                [246, 250, 255, 255]
            } else if dx * dx + dy * dy > 132 {
                [0; 4]
            } else {
                [39, 83, 200, 255]
            };
            let mut c = 0;
            while c < 4 {
                rgba[4 * i + c] = color[c];
                c += 1;
            }
            i += 1;
        }
        rgba
    }

    #[test]
    fn size_64_matches_the_original_logo_exactly() {
        let expected = original_64();
        let actual = rgba(64);
        assert_eq!(actual.len(), expected.len());
        assert_eq!(actual.as_slice(), expected.as_slice());
    }

    #[test]
    fn other_sizes_keep_the_blue_logo_and_clear_corners() {
        for size in [16, 32, 48, 64, 256] {
            let pixels = rgba(size);
            assert_eq!(pixels.len(), (size * size * 4) as usize);
            let (chunks, rest) = pixels.as_chunks::<4>();
            assert!(rest.is_empty());
            assert!(
                chunks.contains(&[39, 83, 200, 255]),
                "size {size} must contain the logo blue"
            );
            assert!(
                chunks.contains(&[0, 0, 0, 0]),
                "size {size} must keep transparent corners"
            );
            assert_eq!(&pixels[..4], &[0, 0, 0, 0][..]);
        }
        assert!(rgba(0).is_empty());
    }
}
