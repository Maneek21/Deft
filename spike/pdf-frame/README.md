# PDF frame spike (throwaway, no PR)

Can pdf.js 6.5.438 render inside an opaque `sandbox="allow-scripts"` srcdoc frame under Deft's CSP?
The frame never fetches: the parent answers every asset request from a fixed manifest over a MessageChannel.

- `gen_corpus.py <pdfjs pkg> <out> <big MB>`: made-up test PDFs (fonts, JPX, CCITT, JBIG2, hostile actions, a big file).
- `build.mjs <pdfjs pkg> <out>`: one hashed-CSP srcdoc per variant.
- `run.mjs`: Playwright engines (`ENGINES`, `VARIANTS`, `BIG=1`). `run-report.mjs safari|ios`: real Safari and the iOS Simulator.
