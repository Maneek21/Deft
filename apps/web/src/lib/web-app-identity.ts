/**
 * Shared by the web app manifest (app/manifest.ts) and the root layout's
 * theme-colour and Apple tags, so the installed app and the browser chrome
 * agree. Each is the main panel, `--surface` in globals.css: the installed
 * app starts dark, and the browser's own bar follows the device's mode.
 */
export const DEFT_APP_NAME = 'Deft';
export const DEFT_THEME_COLOR = '#0F0E0D';
export const DEFT_THEME_COLOR_LIGHT = '#FBFAF7';
export const DEFT_BACKGROUND_COLOR = DEFT_THEME_COLOR;
/** Square app icons derived from the existing brand logo, without cropping. */
export const DEFT_ICON_PATH = '/brand/deft-192.png';
