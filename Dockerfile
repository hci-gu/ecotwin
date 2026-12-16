FROM node:22-alpine AS build

WORKDIR /app

ARG PNPM_VERSION=7.33.7
ARG VITE_MAPBOX_TOKEN
ARG VITE_POCKETBASE_URL

ENV PNPM_HOME=/pnpm
ENV PATH="${PNPM_HOME}:${PATH}"

RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY services/tile-populator/package.json services/tile-populator/package.json

RUN pnpm install --frozen-lockfile

COPY . .

RUN VITE_MAPBOX_TOKEN="${VITE_MAPBOX_TOKEN}" \
    VITE_POCKETBASE_URL="${VITE_POCKETBASE_URL}" \
    pnpm build

FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 8080

CMD ["nginx", "-g", "daemon off;"]
