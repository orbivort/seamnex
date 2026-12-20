/**
 * A path to navigate the whole document to, mounted under the deployment base.
 *
 * A host may serve the bundle from a subpath — the Cloudflare Pages demo serves the portal at
 * `/portal/` — and Vite reports that prefix as `import.meta.env.BASE_URL`. The routers already
 * mount under it, but `window.location.assign('/sign-in')` does not: the browser resolves it against
 * the origin, leaves the application and lands on the host's own 404. Every full navigation this
 * package issues goes through here instead.
 *
 * Read per call rather than captured at module scope so a test can stage a deployment base. The
 * trailing slash is dropped before joining, so `/` resolves to the deployment root (`/`,
 * `/portal/`) instead of the last segment of the base.
 */
export function appPath(path: `/${string}`): string {
  return `${import.meta.env.BASE_URL.replace(/\/$/, '')}${path}`;
}
