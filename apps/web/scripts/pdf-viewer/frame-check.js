// The PDF viewer frame's first lines (build.mjs puts them before pdf.js in the frame's one
// hashed module). pdf.js 6.5.438's modern build needs Map.prototype.getOrInsertComputed and
// Uint8Array.prototype.toHex. Where either is missing, the frame still answers the parent's
// handshake, but only to say { t: 'failed', code: 'unsupported' }, and then stops the module
// before pdf.js runs, so the page shows the download card at once (ruling F3, 7 Dec).
if (typeof Map.prototype.getOrInsertComputed !== 'function' || typeof Uint8Array.prototype.toHex !== 'function') {
  let answered = false;
  window.addEventListener('message', (event) => {
    if (answered || event.source !== window.parent || event.data?.t !== 'deft-pdf-init' || !event.ports?.[0]) return;
    answered = true;
    event.ports[0].postMessage({ t: 'failed', code: 'unsupported' });
  });
  window.parent.postMessage({ t: 'deft-pdf-ready' }, '*');
  throw new Error('deft: this browser lacks what the PDF viewer needs');
}
