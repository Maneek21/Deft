/**
 * Pure helpers for deciding whether a clipboard paste should upload image
 * file(s) or fall through to the text editor.
 *
 * Apps such as Excel, PowerPoint, and OneNote put `text/plain`, `text/html`,
 * and `image/png` on the clipboard together for copied cells. Non-empty plain
 * text means the clipboard is a text paste rather than an image upload.
 */

function hasNonEmptyPlainText(data: DataTransfer): boolean {
  if (typeof data.getData !== 'function') return false;
  try {
    const plain = data.getData('text/plain');
    return typeof plain === 'string' && plain.trim().length > 0;
  } catch {
    return false;
  }
}

export function hasClipboardImagePaste(data: DataTransfer | null | undefined): boolean {
  if (!data || hasNonEmptyPlainText(data)) return false;
  return Array.from(data.items ?? []).some((item) => item.type.startsWith('image/'))
    || Array.from(data.files ?? []).some((file) => file.type.startsWith('image/'));
}

export function clipboardImageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data || hasNonEmptyPlainText(data)) return [];
  const fromItems = Array.from(data.items ?? [])
    .filter((item) => item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  if (fromItems.length > 0) return fromItems;
  return Array.from(data.files ?? []).filter((file) => file.type.startsWith('image/'));
}
