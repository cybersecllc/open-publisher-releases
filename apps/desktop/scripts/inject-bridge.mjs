/**
 * Injects the desktop bridge `<script>` tag into the mirrored `index.html`.
 *
 * Kept in its own module so the injection can be unit-tested without running the whole mirror
 * (`sync-web.mjs` builds the web app and copies `dist/` at import time). The tag goes before the
 * **last** `</body>`: a copied `index.html` can legitimately contain that byte sequence inside an
 * inline script or a comment, and the first occurrence is not the document's closing tag.
 *
 * The injection is idempotent. Re-running the mirror over an already patched copy (a watch build,
 * or `--no-build` after a previous run) must leave one tag, not two: a second module load of
 * `bridge.js` would register a second listener and double every open.
 *
 * @param {string} html the mirrored `index.html`
 * @param {string} tag the exact `<script …></script>` element to insert
 * @returns {string} `html` with exactly one tag before `</body>`
 */
export function injectBridge(html, tag) {
  const close = html.lastIndexOf("</body>");
  if (close === -1) {
    throw new Error("index.html has no </body> to attach the bridge to");
  }
  if (html.includes(tag)) return html;

  const head = html.slice(0, close).replace(/\n?[ \t]*$/, "");
  return `${head}\n    ${tag}\n  ${html.slice(close)}`;
}
