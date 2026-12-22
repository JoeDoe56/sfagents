/**
 * The page of an MCP app (a tool's own interface), as SF Agents serves it: in
 * a sandbox with an origin of its own, so it reaches neither SF Agents' page
 * nor its API, and only the sites its server declared.
 */

const SITE = /^(?:https|wss):\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?$/i;
/** Addresses of this computer and its network are never opened to an app. */
const LOCAL = /^(?:https|wss):\/\/(?:[\d.]+(?::\d+)?$|(?:.*\.)?(?:localhost|local|internal|lan|home\.arpa)(?::\d+)?$)/i;

/** The declared sites of one kind that may go into the policy. */
export function appSites(csp: Record<string, unknown> | undefined, key: string): string[] {
  const list = csp?.[key];
  return Array.isArray(list) ? list.filter((s): s is string => typeof s === 'string' && SITE.test(s) && !LOCAL.test(s)).slice(0, 50) : [];
}

export function appPolicy(csp: Record<string, unknown> | undefined): string {
  const resources = appSites(csp, 'resourceDomains');
  const list = (...sources: string[]) => (sources.length ? sources.join(' ') : "'none'");
  return [
    'sandbox allow-scripts allow-forms',
    "default-src 'none'",
    `script-src ${list("'unsafe-inline'", 'blob:', ...resources)}`,
    `style-src ${list("'unsafe-inline'", ...resources)}`,
    `img-src ${list('data:', 'blob:', ...resources)}`,
    `font-src ${list('data:', ...resources)}`,
    `media-src ${list('data:', 'blob:', ...resources)}`,
    'worker-src blob:',
    `connect-src ${list(...appSites(csp, 'connectDomains'))}`,
    `frame-src ${list(...appSites(csp, 'frameDomains'))}`,
    `base-uri ${list(...appSites(csp, 'baseUriDomains'))}`,
    "form-action 'none'",
    "object-src 'none'",
    "frame-ancestors 'self'",
  ].join('; ');
}
