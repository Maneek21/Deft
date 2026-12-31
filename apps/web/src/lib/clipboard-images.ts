/**
 * Pure helpers for deciding whether a clipboard paste should upload image
 * file(s) or fall through to the text editor.
 *
 * Real-world clipboards containing an image payload fall into three shapes:
 * - Spreadsheet / rich-text selections (Excel, PowerPoint, OneNote, web/doc
 *   copies): non-empty `text/plain` + non-empty `text/html` + image -> text paste.
 * - File-manager image copies (e.g. macOS Finder): `text/plain` filename +
 *   image with no `text/html` -> image paste.
 * - Screenshots and browser "Copy image": image alone or `text/html` (`<img>`)
 *   + image with no `text/plain` -> image paste.
 */

function hasRichTextPaste(data: DataTransfer): boolean {
  if (typeof data.getData !== 'function') return false;
  try {
    const plain = data.getData('text/plain');
    const html = data.getData('text/html');
    return typeof plain === 'string' && plain.trim().length > 0
      && typeof html === 'string' && html.trim().length > 0;
  } catch {
    return false;
  }
}

export function hasClipboardImagePaste(data: DataTransfer | null | undefined): boolean {
  if (!data || hasRichTextPaste(data)) return false;
  return Array.from(data.items ?? []).some((item) => item.type.startsWith('image/'))
    || Array.from(data.files ?? []).some((file) => file.type.startsWith('image/'));
}

export function clipboardImageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data || hasRichTextPaste(data)) return [];
  const fromItems = Array.from(data.items ?? [])
    .filter((item) => item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  if (fromItems.length > 0) return fromItems;
  return Array.from(data.files ?? []).filter((file) => file.type.startsWith('image/'));
}
