//! The tray icon and its badge. The count is drawn into the icon, so the badge looks the same on every
//! platform's tray; the menu's status line says it in words, since Linux trays show no tooltip.

const SIZE: usize = 32;
/// Kitman as `SIZE`×`SIZE` RGBA pixels, drawn by `packages/brand`.
const KITMAN: &[u8; SIZE * SIZE * 4] = include_bytes!("../icons/tray-32.rgba");
const BADGE: [u8; 4] = [0xff, 0x5a, 0x3c, 0xff];
const INK: [u8; 4] = [0x10, 0x18, 0x2b, 0xff];
const WHITE: [u8; 4] = [0xff, 0xff, 0xff, 0xff];
const PROBLEM: [u8; 4] = [0x4a, 0x54, 0x68, 0xff];

/// 3×5 digits, one row per byte, high three bits used.
const DIGITS: [[u8; 5]; 10] = [
    [0b111, 0b101, 0b101, 0b101, 0b111],
    [0b010, 0b110, 0b010, 0b010, 0b111],
    [0b111, 0b001, 0b111, 0b100, 0b111],
    [0b111, 0b001, 0b111, 0b001, 0b111],
    [0b101, 0b101, 0b111, 0b001, 0b001],
    [0b111, 0b100, 0b111, 0b001, 0b111],
    [0b111, 0b100, 0b111, 0b101, 0b111],
    [0b111, 0b001, 0b010, 0b010, 0b010],
    [0b111, 0b101, 0b111, 0b101, 0b111],
    [0b111, 0b101, 0b111, 0b001, 0b111],
];
const PLUS: [u8; 5] = [0b000, 0b010, 0b111, 0b010, 0b000];
const BANG: [u8; 5] = [0b010, 0b010, 0b010, 0b000, 0b010];

fn put(pixels: &mut [u8], x: usize, y: usize, colour: [u8; 4]) {
    if x < SIZE && y < SIZE {
        let at = (y * SIZE + x) * 4;
        pixels[at..at + 4].copy_from_slice(&colour);
    }
}

fn disc(pixels: &mut [u8], cx: f32, cy: f32, radius: f32, colour: [u8; 4]) {
    for y in 0..SIZE {
        for x in 0..SIZE {
            let (dx, dy) = (x as f32 + 0.5 - cx, y as f32 + 0.5 - cy);
            if dx * dx + dy * dy <= radius * radius {
                put(pixels, x, y, colour);
            }
        }
    }
}

fn glyph(pixels: &mut [u8], rows: &[u8; 5], left: usize, top: usize, scale: usize, colour: [u8; 4]) {
    for (row, bits) in rows.iter().enumerate() {
        for column in 0..3 {
            if bits & (0b100 >> column) != 0 {
                for dy in 0..scale {
                    for dx in 0..scale {
                        put(pixels, left + column * scale + dx, top + row * scale + dy, colour);
                    }
                }
            }
        }
    }
}

/// The badge text: the count, or `9+` past nine, which is all a tray icon has room for.
pub fn badge_text(count: usize) -> Option<String> {
    match count {
        0 => None,
        1..=9 => Some(count.to_string()),
        _ => Some("9+".into()),
    }
}

/// RGBA pixels of the tray icon with `count` in the ball, for a badge, `SIZE`×`SIZE`.
pub fn icon_rgba(count: usize) -> Vec<u8> {
    let mut pixels = KITMAN.to_vec();
    if let Some(text) = badge_text(count) {
        disc(&mut pixels, 22.0, 10.0, 10.0, BADGE);
        let glyphs: Vec<&[u8; 5]> = text
            .chars()
            .map(|c| c.to_digit(10).map_or(&PLUS, |d| &DIGITS[d as usize]))
            .collect();
        let scale = if glyphs.len() == 1 { 2 } else { 1 };
        let width = glyphs.len() * 3 * scale + (glyphs.len() - 1) * scale;
        let mut left = 22 - width / 2;
        for rows in glyphs {
            glyph(&mut pixels, rows, left, 10 - 5 * scale / 2, scale, INK);
            left += 4 * scale;
        }
    }
    pixels
}

/// RGBA pixels of the grey icon shown while the Inbox cannot be read, so a stale count is not taken as current.
pub fn problem_icon_rgba() -> Vec<u8> {
    let mut pixels = KITMAN.to_vec();
    for pixel in pixels.as_chunks_mut::<4>().0 {
        let grey = ((u16::from(pixel[0]) + u16::from(pixel[1]) + u16::from(pixel[2])) / 3) as u8;
        pixel[..3].fill(grey);
    }
    disc(&mut pixels, 22.0, 10.0, 10.0, PROBLEM);
    glyph(&mut pixels, &BANG, 19, 5, 2, WHITE);
    pixels
}

/// What the tray shows: the count, or why the Inbox cannot be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    Count(usize),
    Problem(String),
}

impl Status {
    pub fn text(&self) -> String {
        match self {
            Status::Count(0) => "Kitman: 0 decisions need you".into(),
            Status::Count(1) => "Kitman: 1 decision needs you".into(),
            Status::Count(count) => format!("Kitman: {count} decisions need you"),
            Status::Problem(problem) => format!("Kitman: {problem}"),
        }
    }

    pub fn icon(&self) -> tray_icon::Icon {
        let pixels = match self {
            Status::Count(count) => icon_rgba(*count),
            Status::Problem(_) => problem_icon_rgba(),
        };
        tray_icon::Icon::from_rgba(pixels, SIZE as u32, SIZE as u32).expect("the icon is SIZE×SIZE RGBA")
    }
}

/// Tells the person once when the Inbox stops being readable, as the tray alone is easy to miss.
#[derive(Default)]
pub struct Health {
    failing: bool,
}

impl Health {
    pub fn failing(&self) -> bool {
        self.failing
    }

    /// The message to notify, when this poll is the first to fail since the last one that worked.
    pub fn polled(&mut self, problem: Option<&str>) -> Option<String> {
        let newly_failing = problem.is_some() && !self.failing;
        self.failing = problem.is_some();
        problem.filter(|_| newly_failing).map(str::to_string)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn badge_pixels(pixels: &[u8]) -> usize {
        pixels.chunks(4).filter(|p| *p == BADGE).count()
    }

    #[test]
    fn no_badge_when_nothing_needs_the_person() {
        assert_eq!(badge_pixels(&icon_rgba(0)), 0);
        assert_eq!(badge_text(0), None);
    }

    #[test]
    fn the_badge_shows_the_count() {
        assert!(badge_pixels(&icon_rgba(3)) > 0);
        assert_ne!(icon_rgba(3), icon_rgba(4), "each count draws differently");
        assert_eq!(badge_text(12).as_deref(), Some("9+"));
        assert_eq!(Status::Count(0).text(), "Kitman: 0 decisions need you");
        assert_eq!(Status::Count(1).text(), "Kitman: 1 decision needs you");
        assert_eq!(Status::Count(2).text(), "Kitman: 2 decisions need you");
    }

    #[test]
    fn a_problem_greys_the_icon_and_drops_the_count() {
        assert_eq!(badge_pixels(&problem_icon_rgba()), 0);
        assert_ne!(problem_icon_rgba(), icon_rgba(0));
        assert_eq!(
            Status::Problem("Signed out of x. Run `kitman login`.".into()).text(),
            "Kitman: Signed out of x. Run `kitman login`."
        );
    }

    #[test]
    fn a_problem_is_told_once_until_a_poll_works_again() {
        let mut health = Health::default();
        assert_eq!(health.polled(None), None);
        assert_eq!(health.polled(Some("Signed out")), Some("Signed out".into()));
        assert_eq!(health.polled(Some("Signed out")), None);
        assert_eq!(health.polled(None), None);
        assert_eq!(health.polled(Some("unreachable")), Some("unreachable".into()));
    }
}
