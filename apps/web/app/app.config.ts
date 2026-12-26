export default defineAppConfig({
  ui: {
    colors: {
      primary: 'coat',
      secondary: 'mint',
      neutral: 'slate',
      success: 'moss',
      info: 'slate',
      warning: 'honey',
      error: 'berry'
    },
    button: {
      slots: {
        base: 'kitman-button rounded-lg font-display font-bold'
      },
      compoundVariants: [
        {
          variant: ['solid', 'soft', 'subtle', 'outline'],
          class: 'kitman-button-raised'
        },
        {
          variant: ['solid', 'soft', 'subtle', 'outline'],
          loading: false,
          class:
            'disabled:bg-muted disabled:text-dimmed disabled:opacity-100 aria-disabled:bg-muted aria-disabled:text-dimmed aria-disabled:opacity-100'
        },
        {
          variant: ['ghost', 'link'],
          loading: false,
          class: 'disabled:text-dimmed aria-disabled:text-dimmed'
        }
      ]
    },
    switch: {
      compoundVariants: [
        {
          disabled: true,
          loading: false,
          class: { root: 'opacity-100', base: 'data-[state=checked]:bg-accented' }
        }
      ]
    },
    card: {
      slots: {
        root: 'rounded-xl bg-(--kitman-card) shadow-none ring-0',
        header: 'p-4 sm:px-5',
        body: 'p-4 sm:p-5',
        footer: 'p-4 sm:px-5'
      }
    },
    input: {
      slots: {
        base: 'rounded-lg'
      }
    },
    select: {
      slots: {
        base: 'rounded-lg'
      }
    },
    tooltip: {
      slots: {
        content: 'h-auto max-w-[min(20rem,var(--reka-tooltip-content-available-width,100vw))]',
        text: 'whitespace-normal! wrap-anywhere'
      }
    },
    badge: {
      slots: {
        base: 'rounded-full px-2.5 font-semibold'
      },
      compoundVariants: [{ variant: 'subtle', class: 'ring-0' }]
    },
    table: {
      slots: {
        root: 'rounded-xl',
        th: 'px-4 py-3 text-meta',
        td: 'px-4 py-3 text-body'
      }
    },
    modal: {
      variants: {
        overlay: {
          true: { overlay: 'bg-(--kitman-scrim)' }
        },
        fullscreen: {
          false: { content: 'rounded-3xl ring-0' }
        }
      },
      slots: {
        // Keeps the title clear of the absolutely positioned close button.
        wrapper: 'min-w-0 pe-10',
        footer: 'justify-end',
        title:
          'wrap-anywhere text-(length:--text-heading) leading-(--text-heading--line-height) tracking-(--text-heading--letter-spacing) font-display font-bold text-highlighted'
      }
    },
    slideover: {
      variants: {
        overlay: {
          true: { overlay: 'bg-(--kitman-scrim)' }
        },
        side: {
          bottom: { content: 'rounded-t-3xl' }
        }
      },
      slots: {
        content: 'max-w-[27.5rem] bg-elevated shadow-lg',
        header: 'p-4 sm:px-6',
        body: 'p-4 sm:p-6'
      }
    },
    dropdownMenu: {
      slots: {
        content: 'rounded-xl ring-0 shadow-(--kitman-shadow)',
        item: 'before:rounded-lg'
      }
    },
    drawer: {
      slots: {
        content: 'rounded-xl bg-elevated',
        container: 'p-4'
      }
    },
    alert: {
      slots: {
        root: 'rounded-xl',
        title: 'font-display text-lead',
        description: 'opacity-100'
      },
      compoundVariants: [{ variant: 'subtle', class: { root: 'ring-0' } }]
    },
    dashboardPanel: {
      slots: {
        root: 'min-h-0 h-full',
        body: 'gap-5 p-0 sm:gap-6 sm:p-2 xl:p-4'
      }
    },
    dashboardNavbar: {
      slots: {
        root: 'min-h-18 border-0 px-4 sm:px-6 xl:px-8',
        title: 'text-title text-highlighted'
      }
    },
    dashboardToolbar: {
      slots: {
        root: 'border-0 px-4 py-3 sm:px-6 xl:px-8'
      }
    },
    dashboardSidebarToggle: {
      base: '!size-12 shrink-0'
    }
  }
})
