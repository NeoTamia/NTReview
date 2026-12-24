# syntax=docker/dockerfile:1
# NTReview image: Bun runtime, Git, and Mistral Vibe (vibe-acp) installed with uv.
# One image serves both the webhook (`serve`) and the dashboard (`dashboard`).
# Secrets are never baked in: .env, the GitHub App key and the Vibe credential
# are mounted at run time (see compose.yaml and deploy/README.md).

ARG BUN_VERSION=1.5.0
ARG UV_VERSION=0.13.13

FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

FROM oven/bun:${BUN_VERSION}-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:${BUN_VERSION}-slim
ARG VIBE_VERSION=3.2.3
ARG PYTHON_VERSION=3.14

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Vibe lives outside the user's home so a mounted ~/.vibe never hides it.
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_TOOL_DIR=/opt/uv/tools \
    UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    UV_NO_CACHE=1
RUN uv tool install --python "${PYTHON_VERSION}" "mistral-vibe==${VIBE_VERSION}" \
  && vibe --version

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY skills ./skills
COPY assets ./assets

# The `bun` user (uid 1000) owns the mounted .ntreview and ~/.vibe directories.
RUN install -d -o bun -g bun -m 700 /app/.ntreview /home/bun/.vibe
USER bun
ENV HOME=/home/bun \
    NTREVIEW_CONTAINER=1 \
    NTREVIEW_HOST=0.0.0.0 \
    NTREVIEW_PORT=8787 \
    NTREVIEW_DASHBOARD_PORT=8788

EXPOSE 8787 8788
ENTRYPOINT ["bun", "--no-env-file", "src/cli.ts"]
CMD ["serve"]
