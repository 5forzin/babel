FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/cloud/package.json apps/cloud/

RUN pnpm install --frozen-lockfile --filter @babel-harness/cloud...

COPY packages/contracts packages/contracts
COPY apps/cloud apps/cloud

RUN pnpm --filter @babel-harness/contracts run build && pnpm --filter @babel-harness/cloud run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV BIND_HOST=0.0.0.0
ENV PORT=8788
ENV SQLITE_PATH=/data/babel-cloud.sqlite

COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/contracts ./packages/contracts
COPY --from=build /app/apps/cloud ./apps/cloud

RUN mkdir -p /data
EXPOSE 8788
CMD ["node", "apps/cloud/dist/index.js"]
