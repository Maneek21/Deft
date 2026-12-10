// The PDF viewer's worker prelude: prepended to pdf.js's worker (build.mjs). Two narrow
// worker → frame messages, and nothing else crosses:
// - { deftViewer: 'probe', ok }: whether OffscreenCanvas → createImageBitmap works here.
//   pdf.js hands every decoded image to the page that way when OffscreenCanvas exists; where
//   it throws (Safari 27.2 on the macOS CI VM), every image would be blank, so the frame opens
//   the document with raw pixels instead (council ruling 1).
// - { deftViewer: 'warn', k }: the index of one of pdf.js 6.5.438's image-failure warnings
//   below. Only the index: no text from the warning or the document crosses.
// pdf.js's own message handler ignores messages without its targetName.
{
  const post = (message) => { try { self.postMessage(message); } catch { /* the frame is gone */ } };
  // pdf.js 6.5.438 (modern build) needs these built-ins; without them it fails part-way. Say so
  // at once so the frame ends and the page shows the download card (ruling F3, 7 Dec).
  if (typeof Map.prototype.getOrInsertComputed !== 'function' || typeof Uint8Array.prototype.toHex !== 'function') {
    post({ deftViewer: 'unsupported' });
    throw new Error('deft: this browser lacks what the PDF viewer needs');
  }
  // pdf.js 6.5.438 warns through console.warn(`Warning: ${message}`). Each entry leaves an
  // image (or a part of the page) unpainted. Order is the wire format: append only. The list
  // is the orchestrator's (7 Dec): changes go back to them first. "getOperatorList - ignoring
  // XObject:" is the warn() in getOperatorList only; the hasBlendModes site is info() and the
  // getTextContent one is text only, and neither starts with this prefix.
  const IMAGE_FAILURES = [
    (s) => s === 'Warning: Image exceeded maximum allowed size and was removed.',
    (s) => s.startsWith('Warning: Unable to decode inline image: '),
    (s) => s.startsWith('Warning: Unable to decode image '),
    (s) => s.startsWith('Warning: getOperatorList - ignoring XObject: '),
    (s) => s.startsWith('Warning: getTransferableImage - failed: '),
    // 5, 6 (ruling 7 Dec): a stream the parser dropped (NullStream) or passed through raw.
    // Either can be any stream, not only an image, so the frame's notice is generic.
    (s) => s.startsWith('Warning: Invalid stream: '),
    (s) => s.startsWith('Warning: Filter "') && s.endsWith('" is not supported.'),
  ];
  const original = console.warn.bind(console);
  console.warn = (...args) => {
    if (typeof args[0] === 'string') {
      const k = IMAGE_FAILURES.findIndex((matches) => matches(args[0]));
      if (k >= 0) post({ deftViewer: 'warn', k });
    }
    original(...args);
  };
  try {
    const canvas = new OffscreenCanvas(4, 4);
    canvas.getContext('2d').fillRect(0, 0, 4, 4);
    createImageBitmap(canvas).then(
      (bitmap) => { bitmap.close?.(); post({ deftViewer: 'probe', ok: true }); },
      () => post({ deftViewer: 'probe', ok: false }),
    );
  } catch {
    post({ deftViewer: 'probe', ok: false });
  }
}
