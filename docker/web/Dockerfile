# The static web tier for the production deployment (ADR-BE-46).
#
# One origin, two bundles: the console owns `/`, the portal owns `/portal/`. Serving them from the
# same host as the API is what keeps the platform's cookie and CSRF model intact — `apps/api` has no
# CORS layer and refuses a cookie-authenticated request whose `Origin` is not in `APP_ORIGINS`.
#
# Two stages. `build` needs the whole frontend workspace, so it installs the filtered dependency
# graph and runs the two Vite builds; `runtime` copies the nine-odd megabytes of already-hashed
# assets into nginx and nothing else. The build does not survive into the image.
#
# The bundle is host-specific on purpose: `VITE_PORTAL_URL` is compiled into the console, so a host
# that answers at another name builds its own image — the same rule the API image follows for its
# build revision (`apps/api/Dockerfile`).
#
# Base paths are the load-bearing build arguments. `import.meta.env.BASE_URL` decides the asset URLs,
# the router basename and the worker path at once, so the portal is built with `/portal/` and the
# console with `/`; building both at `/` produces a portal whose assets 404 under its prefix.

# syntax=docker/dockerfile:1.7

FROM node:24.22.1-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53 AS build

# `/app`, `/app/apps` and `/app/packages` are created and owned before the copy: `pnpm` writes a
# `node_modules` inside every workspace package it installs, and a root-owned parent would fail the
# install three packages deep. The same reasoning is in `apps/api/Dockerfile`.
WORKDIR /app
RUN mkdir -p /app/apps/console /app/apps/portal \
             /app/packages/config /app/packages/api-client /app/packages/domain \
             /app/packages/mocks /app/packages/shell /app/packages/ui /app/packages/utils && \
    chown -R node:node /app

# Manifests first: a source change must not invalidate the dependency layer.
COPY --chown=node:node pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY --chown=node:node packages/config/package.json packages/config/
COPY --chown=node:node packages/api-client/package.json packages/api-client/
COPY --chown=node:node packages/domain/package.json packages/domain/
COPY --chown=node:node packages/mocks/package.json packages/mocks/
COPY --chown=node:node packages/shell/package.json packages/shell/
COPY --chown=node:node packages/ui/package.json packages/ui/
COPY --chown=node:node packages/utils/package.json packages/utils/
COPY --chown=node:node apps/console/package.json apps/console/
COPY --chown=node:node apps/portal/package.json apps/portal/

# Corepack is deprecated from Node 25 on; the version is read from `packageManager` so this image,
# CI and a contributor checkout cannot disagree. Never pass a mirror URL carrying credentials — a
# build argument is recorded in the image history.
#
# As root, because npm's global prefix is root-owned; the `pnpm` it installs is executable by the
# `node` user that runs the install below.
ARG NPM_REGISTRY=
RUN set -eu; \
    version="$(sed -n 's/.*"packageManager":[[:space:]]*"pnpm@\([^"]*\)".*/\1/p' package.json)"; \
    test -n "$version"; \
    registry=; \
    if [ -n "$NPM_REGISTRY" ]; then registry="--registry=$NPM_REGISTRY"; fi; \
    npm install -g --cache /tmp/npm "pnpm@$version" $registry; \
    rm -rf /tmp/npm; \
    pnpm --version

USER node

# Development dependencies are the point here: Vite, TypeScript and the Tailwind plugin are what
# build the bundle. `--filter …...` scopes the install to the two apps and their workspace closure,
# so the API's dependency tree is not resolved a second time.
RUN --mount=type=cache,id=pnpm-store,target=/home/node/.local/share/pnpm/store,sharing=locked,uid=1000,gid=1000 \
    set -eu; \
    registry=; \
    if [ -n "$NPM_REGISTRY" ]; then registry="--registry=$NPM_REGISTRY"; fi; \
    pnpm install --frozen-lockfile \
      --filter @seamnex/console... --filter @seamnex/portal... $registry

COPY --chown=node:node packages/config packages/config
COPY --chown=node:node packages/api-client packages/api-client
COPY --chown=node:node packages/domain packages/domain
COPY --chown=node:node packages/mocks packages/mocks
COPY --chown=node:node packages/shell packages/shell
COPY --chown=node:node packages/ui packages/ui
COPY --chown=node:node packages/utils packages/utils
COPY --chown=node:node apps/console apps/console
COPY --chown=node:node apps/portal apps/portal

# GPL-3.0 §4/§6: the licence and notices travel with the object code the image conveys.
COPY --chown=node:node LICENSE THIRD-PARTY-NOTICES.md ./

# The public portal URL the console links to. Empty is the development default in the bundle
# (`https://localhost:5173`), so a production build must supply it; the runbook does.
ARG VITE_PORTAL_URL=

# `VITE_API_BASE_URL` stays unset on purpose: an empty value compiles to `/api/v1`, which the edge
# routes to the API on this same origin. A set value would move the session cookie to a third party.
#
# `verify-deps-before-run=false`: the install above is filtered to the two apps, and pnpm's pre-run
# check reads that as an incomplete install and tries to re-install the whole workspace — which is
# not present here (the API and `@seamnex/db` manifests are deliberately outside this context) and
# would prompt to purge `node_modules` in a non-TTY. The dependency graph this build needs is
# installed; the check is about a different, wider one.
RUN VITE_BASE_PATH=/ VITE_PORTAL_URL="$VITE_PORTAL_URL" \
    pnpm --config.verify-deps-before-run=false --filter @seamnex/console build
RUN VITE_BASE_PATH=/portal/ \
    pnpm --config.verify-deps-before-run=false --filter @seamnex/portal build

# ---------------------------------------------------------------------------------------------------
FROM nginx:1.31-alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8 AS runtime

ARG GIT_SHA=unknown
ARG SEAMNEX_BUILD_VERSION=0.0.0
LABEL org.opencontainers.image.title="Seamnex web tier" \
      org.opencontainers.image.description="Production static host for the Seamnex operator console and end-user portal" \
      org.opencontainers.image.licenses="GPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/orbivort/seamnex" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.version="${SEAMNEX_BUILD_VERSION}" \
      org.opencontainers.image.base.name="nginx:1.31-alpine" \
      org.opencontainers.image.base.digest="sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8"

# The complete main configuration replaces the image's own: it listens on an unprivileged port,
# writes its pid and temp files under `/tmp`, and logs to the container's stdout/stderr. That is what
# allows the worker to run as `nginx` rather than root.
COPY docker/web/nginx.conf /etc/nginx/nginx.conf
COPY docker/web/security-headers.conf /etc/nginx/security-headers.conf
COPY docker/web/server.conf /etc/nginx/server.conf

COPY --from=build /app/apps/console/dist /usr/share/nginx/html
COPY --from=build /app/apps/portal/dist /usr/share/nginx/html/portal
COPY LICENSE THIRD-PARTY-NOTICES.md /usr/share/doc/seamnex/

USER nginx
EXPOSE 8080

# Liveness only: the index is the one response that proves the bundle was copied. A missing asset is
# a deploy defect the browser reports, not a reason to restart a healthy server.
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=5 \
    CMD wget -qO- http://127.0.0.1:8080/ >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["nginx", "-g", "daemon off;"]
