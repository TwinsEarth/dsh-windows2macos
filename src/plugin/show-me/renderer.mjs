/**
 * Renderer entry for the ShowMe sub-plugin.
 *
 * Kept separate from `selector.mjs` so a caller can render a forced view without importing the
 * decision logic. The HTML writer remains a pure function; it never reads credentials or the
 * network, and it never writes the file itself (the tool owns the bounded artifact write).
 */
export { buildShowMeHtml, publicSelection, renderShowMeView } from '../show-me.mjs';
