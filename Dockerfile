FROM node:22-alpine AS builder
WORKDIR /src

RUN corepack enable && corepack prepare pnpm@12.16.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/core/package.json ./packages/core/package.json
COPY packages/adapters/package.json ./packages/adapters/package.json
COPY apps/cli/package.json ./apps/cli/package.json
COPY apps/studio/package.json ./apps/studio/package.json

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY apps ./apps

RUN pnpm run build
RUN pnpm --filter @ghost-alpha/graftdb deploy --prod --legacy /prod/graftdb

FROM node:22-alpine AS runtime
LABEL org.opencontainers.image.title="GraftDB" \
      org.opencontainers.image.description="Local-first Visual Database Subsetter, Deterministic PII Anonymizer & Seed Studio" \
      org.opencontainers.image.source="https://github.com/ductinhkzz/graftdb" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production
WORKDIR /work

COPY --from=builder --chown=node:node /prod/graftdb /app
RUN chown node:node /work

USER node
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["--help"]
