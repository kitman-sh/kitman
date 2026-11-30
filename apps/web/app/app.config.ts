export default defineAppConfig({
  ui: {
    colors: {
      primary: 'cobalt',
      secondary: 'aqua',
      neutral: 'graphite',
      success: 'emerald',
      info: 'sky',
      warning: 'amber',
      error: 'rose'
    },
    button: {
      slots: {
        base: 'rounded-lg font-semibold'
      },
      compoundVariants: [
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
        root: 'rounded-xl shadow-none',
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
        base: 'rounded-md font-semibold'
      }
    },
    table: {
      slots: {
        root: 'rounded-xl',
        th: 'px-4 py-3 text-meta',
        td: 'px-4 py-3 text-body'
      }
    },
    modal: {
      slots: {
        // Keeps the title clear of the absolutely positioned close button.
        wrapper: 'min-w-0 pe-10',
        footer: 'justify-end',
        title:
          'wrap-anywhere text-(length:--text-heading) leading-(--text-heading--line-height) tracking-(--text-heading--letter-spacing) font-bold text-highlighted'
      }
    },
    slideover: {
      slots: {
        content: 'max-w-[27.5rem] bg-elevated shadow-lg',
        header: 'p-4 sm:px-6',
        body: 'p-4 sm:p-6'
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
        root: 'rounded-xl'
      }
    },
    dashboardPanel: {
      slots: {
        root: 'min-h-0 h-full',
        body: 'gap-5 p-4 sm:gap-6 sm:p-6 xl:p-8'
      }
    },
    dashboardNavbar: {
      slots: {
        root: 'min-h-18 border-b border-muted bg-default px-4 sm:px-6 xl:px-8',
        title: 'text-title text-highlighted'
      }
    },
    dashboardToolbar: {
      slots: {
        root: 'border-b border-muted bg-default px-4 py-3 sm:px-6 xl:px-8'
      }
    },
    dashboardSidebarToggle: {
      base: '!size-12 shrink-0'
    }
  }
})
