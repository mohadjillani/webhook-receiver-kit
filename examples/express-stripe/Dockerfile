# Build context is the repository root:
#   docker build -f examples/express-stripe/Dockerfile .
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# mongodb-memory-server would download a mongod binary during install.
ENV MONGOMS_DISABLE_POSTINSTALL=1
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm run example:build

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
# The example imports the library by its package name (a self-reference through
# `exports`), so the root manifest has to sit next to dist. Its devDependencies
# are dropped first: with NODE_ENV=production npm omits dev, and an explicit
# `npm install express` whose spec matches a devDependency entry is pruned as
# dev too, so it reports "up to date" and installs nothing.
COPY --from=build /app/package.json ./
RUN node -e "const fs = require('node:fs'); \
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')); \
  delete pkg.devDependencies; delete pkg.scripts; \
  fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2));"
# The library has no runtime dependencies; the example needs these three.
RUN npm install --no-save --no-audit --no-fund express@^5.2.1 ioredis@^5.4.0 bullmq@^5.0.0 \
  && npm cache clean --force
COPY --from=build /app/dist dist
COPY --from=build /app/examples/express-stripe/dist examples/express-stripe/dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "examples/express-stripe/dist/server.js"]
