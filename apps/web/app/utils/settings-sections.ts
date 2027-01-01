export type SettingsSection = {
  readonly id: string
  readonly label: string
  readonly icon: string
  readonly to: string
}

const section = (id: string, label: string, icon: string): SettingsSection => ({
  id,
  label,
  icon,
  to: `/settings/${id}`
})

const profile = section('profile', 'Profile', 'i-lucide-user')

export const settingsGroups: readonly { readonly label: string; readonly sections: readonly SettingsSection[] }[] = [
  {
    label: 'Account',
    sections: [
      profile,
      section('notifications', 'Notifications', 'i-lucide-bell'),
      section('preferences', 'Preferences', 'i-lucide-sliders-horizontal'),
      section('harness-sync', 'Harness sync', 'i-lucide-terminal')
    ]
  },
  {
    label: 'Workspace',
    sections: [
      section('general', 'General', 'i-lucide-settings'),
      section('members', 'Members', 'i-lucide-users'),
      section('teams', 'Teams', 'i-lucide-hash'),
      section('task-types', 'Task Types and templates', 'i-lucide-list'),
      section('labels', 'Labels', 'i-lucide-tag'),
      section('forges', 'Forges', 'i-lucide-git-branch'),
      section('connections', 'Connections', 'i-lucide-plug'),
      section('secrets', 'Secrets', 'i-lucide-key-round'),
      section('claims', 'Claims', 'i-lucide-lock'),
      section('storage', 'Storage', 'i-lucide-hard-drive'),
      section('kits', 'Kits and deploys', 'i-lucide-package'),
      section('model-routing', 'Model routing', 'i-lucide-cpu'),
      section('finding-related-work', 'Finding related work', 'i-lucide-sparkles'),
      section('releases', 'Delivery and releases', 'i-lucide-rocket'),
      section('boundaries', 'Agent boundaries', 'i-lucide-shield'),
      section('transcripts', 'Transcripts and data', 'i-lucide-history'),
      section('feedback', 'Kitman Feedback', 'i-lucide-message-square'),
      section('audit', 'Audit log', 'i-lucide-book-open')
    ]
  }
]

const sections = settingsGroups.flatMap(group => group.sections)

/** The section a Settings URL names; Profile for Settings itself or a section that does not exist. */
export const settingsSection = (id: string | undefined): SettingsSection =>
  sections.find(candidate => candidate.id === id) ?? profile
