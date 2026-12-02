/**
 * Selector entry for the ShowMe sub-plugin.
 *
 * The real implementation lives in `../show-me.mjs` next to the renderers, because the tool output
 * adapter and the HTML writer share the same module. This file is the stable import point for the
 * fleet dispatcher and for tests: `selector` answers "which view", `renderer` answers "draw it".
 */
export {
  FLEET_VERDICTS,
  SHOW_ME_TYPES,
  SHOW_ME_VIEW_KINDS,
  resolveFleetVerdict,
  selectShowMe,
} from '../show-me.mjs';
