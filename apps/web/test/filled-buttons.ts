const filledColors = ['primary', 'secondary', 'success', 'info', 'warning', 'error'].map(color => `bg-${color}`)

/** The buttons and links inside `root` drawn as a filled main action, primary or another colour, by label. */
export const filledPrimaryButtons = (root: Element) =>
  [...root.querySelectorAll('button, a')].flatMap(control =>
    filledColors.some(filled => control.classList.contains(filled))
      ? [control.textContent?.trim() || control.getAttribute('aria-label') || control.outerHTML]
      : []
  )
