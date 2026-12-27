# One image for both roles: PULSE_ROLE=api (also serves the dashboard) or PULSE_ROLE=worker.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/change-engine/package.json packages/change-engine/
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/extension/package.json apps/extension/
COPY tools/fixture-site/package.json tools/fixture-site/
COPY tools/e2e/package.json tools/e2e/
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
# Only used when BROWSER_RENDERING=true; see docs/DEPLOYMENT.md.
RUN apk add --no-cache chromium
ENV BROWSER_EXECUTABLE=/usr/bin/chromium-browser
ENV NODE_ENV=production WEB_DIST_DIR=/app/apps/web/dist PULSE_DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages packages
COPY --from=build /app/apps/api apps/api
COPY --from=build /app/apps/web/dist apps/web/dist
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app/apps/api
EXPOSE 4000
CMD ["node", "dist/main.js"]
