//! Kitman's colours, for Rune's theme: a white sheet by day, `night` by night. What each is for: `brand-spec.md`.

use rune::tok::{self, Theme};
use rune::{oklch, Color};

pub fn ink() -> Color {
    oklch(0.212, 0.04, 265.8)
}

/// Kitman's pick.
pub fn butter() -> Color {
    oklch(0.916, 0.128, 94.1)
}

/// Needs you, and nothing else.
pub fn ball() -> Color {
    oklch(0.685, 0.206, 32.5)
}

/// Text that says something failed.
pub fn error(dark: bool) -> Color {
    if dark {
        oklch(0.78, 0.12, 5.0)
    } else {
        oklch(0.473, 0.178, 14.0)
    }
}

pub fn theme(dark: bool) -> Theme {
    if dark {
        Theme {
            bg: oklch(0.276, 0.049, 265.3),
            card: oklch(0.31, 0.053, 265.5),
            text: oklch(0.974, 0.006, 220.0),
            text_secondary: oklch(0.8, 0.028, 262.0),
            indicator: oklch(0.48, 0.06, 264.0),
            ..tok::theme(true)
        }
    } else {
        Theme {
            bg: oklch(0.974, 0.02, 169.4),
            text: ink(),
            text_secondary: oklch(0.445, 0.035, 264.1),
            ..tok::theme(false)
        }
    }
}
