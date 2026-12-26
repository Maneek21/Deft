// Starts the download of a file the browser saves itself: a form with a pass
// that works once, sent into a hidden frame. The page stays, nothing of the
// file is held in memory, and no secret is in an address. The API's answer to
// a good pass is a download, which leaves the frame as it was; any other
// answer is a page in the frame, and that is a refusal.
import { YOUR_DATA_PATH } from './your-data';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
const FRAME = 'deft-your-data-download';

/** True when the frame shows an answer, not the empty page it starts with. */
function showsAnswer(frame: HTMLIFrameElement): boolean {
  try {
    return frame.contentWindow?.location.href !== 'about:blank';
  } catch {
    return true; // of another address: the API's answer or the browser's error page
  }
}

/** Sends the pass. The browser goes on with the download by itself, also after the page is left. */
export function startYourDataDownload(pass: string, onRefused: () => void): void {
  document.querySelector(`iframe[name="${FRAME}"]`)?.remove();
  const frame = document.createElement('iframe');
  frame.name = FRAME;
  frame.title = 'Download';
  frame.hidden = true;
  frame.addEventListener('load', () => { if (showsAnswer(frame)) onRefused(); });
  document.body.appendChild(frame);

  const form = document.createElement('form');
  form.method = 'POST';
  form.action = `${API_URL}${YOUR_DATA_PATH}/download`;
  form.target = FRAME;
  form.hidden = true;
  const field = document.createElement('input');
  field.type = 'hidden';
  field.name = 'pass';
  field.value = pass;
  form.appendChild(field);
  document.body.appendChild(form);
  form.submit();
  form.remove();
}
