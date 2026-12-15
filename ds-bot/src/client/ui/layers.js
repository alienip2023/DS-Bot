// The one stacking ladder for every overlay surface.
//
// `LAYER` is the JS source of truth; `LAYER_CSS` publishes the same numbers
// as `--bt-z-*` custom properties so stylesheets consume the identical
// tokens (`z-index: var(--bt-z-popover)`) instead of scattering literals.
// Local stacking inside a host surface (a pane, a settings card) stays a
// small plain number — only cross-surface stacking uses this ladder.
export const LAYER = Object.freeze({
  PANE: 45,
  FLOAT: 50,
  CONSOLE: 60,
  CONSOLE_CHILD: 61,
  JOINED_CARDS: 62,
  POPOVER: 65,
  RELEASE_NOTES: 66,
  PALETTE: 70,
  MODAL: 75,
  ALERT: 82,
  SELECT: 85,
  LIGHTBOX: 90,
  COACH: 95,
  TOAST: 1000,
  SETTINGS_SELECT: 1100,
  DRAG: 2147483647,
})

export const LAYER_CSS = `:root{--bt-z-pane:${LAYER.PANE};--bt-z-float:${LAYER.FLOAT};--bt-z-console:${LAYER.CONSOLE};--bt-z-console-child:${LAYER.CONSOLE_CHILD};--bt-z-joined-cards:${LAYER.JOINED_CARDS};--bt-z-release-notes:${LAYER.RELEASE_NOTES};--bt-z-popover:${LAYER.POPOVER};--bt-z-palette:${LAYER.PALETTE};--bt-z-modal:${LAYER.MODAL};--bt-z-alert:${LAYER.ALERT};--bt-z-select:${LAYER.SELECT};--bt-z-lightbox:${LAYER.LIGHTBOX};--bt-z-coach:${LAYER.COACH};--bt-z-toast:${LAYER.TOAST};--bt-z-drag:${LAYER.DRAG}}`
