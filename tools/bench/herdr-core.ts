export const herdrCoreInstall = (url = 'https://releases.herdr.dev/core/install.sh') => [
  'sh',
  '-c',
  `installer=$(curl -fsSL ${url}) && rm -f "$HOME/.local/bin/herdr-core" && printf '%s\\n' "$installer" | sh`
]
