# Kitman Web — extracted brand spec

Source: `today-workspace.html` (`:root` tokens) and the approved Signal K asset.

```css
:root {
  --bg: oklch(97.2% 0.009 250);
  --surface: oklch(100% 0 0);
  --fg: oklch(24.5% 0.057 266);
  --muted: oklch(53.5% 0.040 255);
  --border: oklch(90.1% 0.017 254);
  --accent: oklch(51.6% 0.209 267);
}
```

- **Display / body:** `"Public Sans", system-ui, -apple-system, "Segoe UI", sans-serif`
- **Mono:** `ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", Menlo, monospace`

## Observed posture

1. A compact 96px cobalt navigation rail carries the Signal K mark, labelled destinations, Settings, then the member avatar.
2. The app uses a cool-mist canvas and white bounded work surfaces, with 8px controls and 12px panels; a surface uses a border *or* a tight shadow, never both broadly.
3. Cobalt is concentrated on navigation, focus, selection, and the primary action. Aqua means active automation—not decoration.
4. Pages orient a person with a concise title and one useful sentence, then lead with the one decision or blocker that needs their call.
5. Lists, split panes, timelines, steppers, and collapsible evidence are preferred over dashboard-card grids; people remain task participants while Loops describe execution.

**System:** A calm, evidence-led operational interface that keeps the next human decision and the execution context visible without turning work into a monitoring dashboard.
