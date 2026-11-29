FROM node:24.13.0-alpine3.23@sha256:cd6fb7efa6490f039f3471a189214d5f548c11df1ff9e5b181aa49e22c14383e AS dependencies
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/platform/package.json ./apps/platform/package.json
COPY packages/platform-contracts/package.json ./packages/platform-contracts/package.json
RUN corepack install --global pnpm@10.33.0 && \
    corepack pnpm --filter @momo/platform... install --prod --frozen-lockfile --ignore-scripts

FROM node:24.13.0-alpine3.23@sha256:cd6fb7efa6490f039f3471a189214d5f548c11df1ff9e5b181aa49e22c14383e
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=1000:1000 --from=dependencies /app/node_modules ./node_modules
COPY --chown=1000:1000 --from=dependencies /app/apps/platform/node_modules ./apps/platform/node_modules
COPY --chown=1000:1000 --from=dependencies /app/packages/platform-contracts/node_modules ./packages/platform-contracts/node_modules
COPY --chown=1000:1000 apps/platform/package.json ./apps/platform/package.json
COPY --chown=1000:1000 apps/platform/src ./apps/platform/src
COPY --chown=1000:1000 apps/platform/migrations ./apps/platform/migrations
COPY --chown=1000:1000 apps/platform/scripts ./apps/platform/scripts
COPY --chown=1000:1000 packages/platform-contracts/package.json ./packages/platform-contracts/package.json
COPY --chown=1000:1000 packages/platform-contracts/src ./packages/platform-contracts/src
COPY --chown=1000:1000 packages/phone-protocol/src/pairing-code.ts ./packages/phone-protocol/src/pairing-code.ts
COPY --chown=1000:1000 shared ./shared
COPY --chown=1000:1000 LICENSE NOTICE ./licenses/
USER node
ENTRYPOINT ["node", "--experimental-strip-types"]
CMD ["/app/apps/platform/src/main.ts"]
