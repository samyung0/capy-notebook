# The question canvas picture service (board-render/server.mjs, Epo 2026-12-08).
# Context: the repository root, for the app sources its page is built from:
# the board and its picture code (src/boardRender/main.ts), built with the app's
# own Vite config, so a picture is the one Done in the quiz editor makes.

FROM node:22-bookworm-slim AS page
RUN corepack enable
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY ops/package.json ./ops/
COPY collaboration-rs/crates/notes/markdown/package.json ./collaboration-rs/crates/notes/markdown/
# BlockSuite is a workspace of plain source files (vendor/blocksuite/README.md).
COPY vendor/blocksuite ./vendor/blocksuite
# No install scripts: the build needs none (they fetch Sentry's CLI, build
# node-canvas and sharp, and set up git hooks).
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig*.json vite.config.ts vite-*.ts board-render.html ./
COPY project.inlang ./project.inlang
COPY messages ./messages
COPY public ./public
COPY src ./src
# No deploy/.env: the page reads no environment.
RUN CAPY_BUILD=board-render CAPY_ENV_DIR=/nonexistent \
    node --max-old-space-size=6144 node_modules/vite/bin/vite.js build \
    && node -p "require('./node_modules/@playwright/test/package.json').version" > /workspace/playwright-version

FROM node:22-bookworm-slim
# OS packages take their repository's security fixes at build. The date keys the
# deploy layer cache: bump it when the daily image scan flags a fixed advisory
# (openwiki/deployment-runbook.md, Image scan).
ARG OS_PACKAGES=2026-12-08
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /srv/board-render
COPY --from=page /workspace/playwright-version ./
# Chromium's headless shell and the libraries and fonts it needs, from the
# Playwright the repository's tests pin.
RUN apt-get update \
    && apt-get upgrade -y \
    && npm install --omit=dev --no-save "playwright-core@$(cat playwright-version)" \
    && npx playwright-core install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm
COPY --from=page /workspace/dist-board-render ./page
COPY board-render/server.mjs ./
ENV BOARD_RENDER_PAGE_DIR=/srv/board-render/page
USER node
EXPOSE 8095
CMD ["node", "server.mjs"]
