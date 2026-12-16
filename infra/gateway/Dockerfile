# Builds the website, then serves it with nginx, which also proxies /api/* and /auth.
FROM node:24-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ .
RUN npm run build

FROM nginx:alpine
COPY infra/gateway/nginx.conf.template /etc/nginx/templates/default.conf.template
ENV NGINX_RESOLVER=127.0.0.11 SVC_SUFFIX=
COPY --from=web /web/dist /usr/share/nginx/html
EXPOSE 8080
