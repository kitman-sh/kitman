/** An app path, such as `/runs/1`, below `base`: the app's public address, or the path it is served at. */
export const webAddress = (base: string, path: string) => `${base.replace(/\/+$/u, '')}${path}`

/** The origin of an http address, which is all a browser names; anything else, such as `*`, stays as it is. */
export const webOrigin = (address: string) =>
  /^https?:\/\//iu.test(address) && URL.canParse(address) ? new URL(address).origin : address
