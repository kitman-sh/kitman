export const UnsafeProviderContentPattern = [
  '```',
  '[dD][iI][fF][fF]\\s*--\\s*[gG][iI][tT]',
  '@@',
  '[tT][eE][rR][mM][iI][nN][aA][lL][\\s_-]*[lL][oO][gG]',
  '[rR][aA][wW][\\s_-]*[lL][oO][gG]',
  '[pP][rR][oO][vV][iI][dD][eE][rR][\\s_-]*[pP][aA][yY][lL][oO][aA][dD]',
  '[pP][rR][oO][vV][iI][dD][eE][rR][\\s_-]*[cC][oO][mM][mM][eE][nN][tT]',
  '[rR][aA][wW][\\s_-]*[pP][rR][oO][vV][iI][dD][eE][rR]',
  '\\b[sS][kK]-',
  '[gG][hH][pP]_',
  '[gG][lL][pP][aA][tT]-',
  '[bB][eE][aA][rR][eE][rR]\\s',
  '\\b[eE][yY][jJ]'
].join('|')

// Free text such as a title may say "token" or "API key"; a short identifier such as a label or scope may not.
const CredentialWordPattern = [
  '[tT][oO][kK][eE][nN]',
  '[sS][eE][cC][rR][eE][tT]',
  '[pP][aA][sS][sS][wW][oO][rR][dD]',
  '[pP][rR][iI][vV][aA][tT][eE][\\s_-]*[kK][eE][yY]',
  '[aA][pP][iI][\\s_-]*[kK][eE][yY]'
].join('|')

export const SafeProviderMetadataPattern = `^(?!.*(?:${UnsafeProviderContentPattern}|${CredentialWordPattern}))[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,119}$`
