// The PDF viewer frame's first lines (build.mjs puts them before pdf.js in the frame's one
// hashed module). pdf.js 6.5.438's modern build needs Map.prototype.getOrInsertComputed and
// Uint8Array.prototype.toHex. Where either is missing, the frame still answers the parent's
// handshake, but only to say { t: 'failed', code: 'unsupported' }, and then stops the module
// before pdf.js runs, so the page shows the download card at once (ruling F3, 7 Dec).
// S3 (ruling 7 Dec): CSP does not govern WebRTC, so its constructors are taken off the frame's
// window before pdf.js runs: undefined and non-configurable. The frame's CSP (frame-src and
// child-src 'none') keeps a nested frame from handing them back. Known limit: a pdf.js bug
// that let code run here could still look for other paths; the frame holds only the PDF's own
// bytes, with no app data and no parent origin.
for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCRtpSender', 'RTCRtpReceiver']) {
  try {
    Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false, enumerable: false });
  } catch {
    // Already non-configurable in this engine: the corpus test reports it.
  }
}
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
