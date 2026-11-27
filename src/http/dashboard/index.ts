import { DASHBOARD_JS } from "./client.js";
import { DASHBOARD_FAVICON_SVG, DASHBOARD_HTML } from "./html.js";
import { DASHBOARD_CSS } from "./styles.js";

export const DASHBOARD_CLIENT_ASSETS = {
  html: DASHBOARD_HTML,
  css: DASHBOARD_CSS,
  js: DASHBOARD_JS,
  faviconSvg: DASHBOARD_FAVICON_SVG,
} as const;
