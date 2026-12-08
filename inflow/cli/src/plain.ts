export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Free text for a pull request, a comment or a merge commit message: no "#12", "GH-12", "owner/repo#12" or issue link
 * that GitHub could read as a reference (a closing keyword before one would close that ticket), and no "@name" that
 * would notify someone. A zero-width space breaks each.
 */
export const plain = (text: string): string =>
  oneLine(text)
    .replace(/https?:\/\//gi, (m) => `${m}\u200b`)
    .replace(/#(?=\d)/g, '#\u200b')
    .replace(/\bgh-(?=\d)/gi, (m) => `${m}\u200b`)
    .replace(/@/g, '@\u200b');
