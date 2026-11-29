FROM node:24.13.0-alpine3.23@sha256:cd6fb7efa6490f039f3471a189214d5f548c11df1ff9e5b181aa49e22c14383e AS build
WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/console/package.json ./apps/console/package.json
COPY packages/platform-contracts/package.json ./packages/platform-contracts/package.json
RUN corepack install --global pnpm@10.33.0 && \
    corepack pnpm --filter @momo/console... install --frozen-lockfile --ignore-scripts
COPY apps/console ./apps/console
COPY packages/platform-contracts/src ./packages/platform-contracts/src
COPY shared/pairing-code.ts ./shared/pairing-code.ts
COPY packages/phone-protocol/src/pairing-code.ts ./packages/phone-protocol/src/pairing-code.ts
ENV NUXT_TELEMETRY_DISABLED=1 NITRO_PRESET=node-server
RUN corepack pnpm --filter @momo/console build

FROM node:24.13.0-alpine3.23@sha256:cd6fb7efa6490f039f3471a189214d5f548c11df1ff9e5b181aa49e22c14383e
ENV NODE_ENV=production HOST=127.0.0.1 PORT=3001
WORKDIR /app
COPY --chown=1000:1000 --from=build /build/apps/console/.output ./.output
COPY --chown=1000:1000 LICENSE NOTICE apps/console/LICENSE.template ./licenses/
USER node
ENTRYPOINT ["node", "/app/.output/server/index.mjs"]
