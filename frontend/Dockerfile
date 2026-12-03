# Build stage
FROM node:22-alpine AS build

WORKDIR /app

# Accept build arguments for Vite environment variables
ARG VITE_FIREBASE_API_KEY
ARG VITE_FIREBASE_AUTH_DOMAIN
ARG VITE_FIREBASE_PROJECT_ID
ARG VITE_FIREBASE_STORAGE_BUCKET
ARG VITE_FIREBASE_MESSAGING_SENDER_ID
ARG VITE_FIREBASE_APP_ID
ARG VITE_API_URL

# Set environment variables from build args (do NOT set NODE_ENV before installing dev deps)
ENV VITE_FIREBASE_API_KEY=$VITE_FIREBASE_API_KEY \
    VITE_FIREBASE_AUTH_DOMAIN=$VITE_FIREBASE_AUTH_DOMAIN \
    VITE_FIREBASE_PROJECT_ID=$VITE_FIREBASE_PROJECT_ID \
    VITE_FIREBASE_STORAGE_BUCKET=$VITE_FIREBASE_STORAGE_BUCKET \
    VITE_FIREBASE_MESSAGING_SENDER_ID=$VITE_FIREBASE_MESSAGING_SENDER_ID \
    VITE_FIREBASE_APP_ID=$VITE_FIREBASE_APP_ID \
    VITE_API_URL=$VITE_API_URL

# Copy lockfiles for deterministic installs
COPY package.json package-lock.json ./

# Install dependencies including devDependencies (tsc lives here)
RUN npm ci --silent --no-audit --no-fund && npm cache clean --force

# Copy source code
COPY . .

# Build the application (VITE_* envs are inlined now)
RUN npm run build

# Runtime stage. An exact version, so a rebuild can't change nginx underneath; Dependabot
# proposes updates.
FROM nginx:1.31.10-alpine

WORKDIR /

# Copy build artifacts
COPY --from=build /app/build /usr/share/nginx/html
# Nginx config and the snippets it includes
COPY nginx.conf /etc/nginx/nginx.conf
COPY security-headers.conf /etc/nginx/security-headers.conf
COPY page-proxy.conf /etc/nginx/page-proxy.conf
# Writes /etc/nginx/runtime/*.conf from these variables at each start (see the script). The image
# stays the same for every deployment; Compose sets them.
COPY runtime-config.sh /docker-entrypoint.d/40-runtime-config.sh
ENV TRUSTED_PROXIES="" \
    REAL_IP_HEADER="X-Forwarded-For" \
    PUBLIC_BASE_URL="" \
    FIREBASE_AUTH_PROXY=""

# Ensure nginx user can read/write necessary dirs and drop privileges. The sed guards against a
# checkout that turned the script's line endings into CRLF.
RUN sed -i 's/\r$//' /docker-entrypoint.d/40-runtime-config.sh \
    && chmod 755 /docker-entrypoint.d/40-runtime-config.sh \
    && mkdir -p /etc/nginx/runtime \
    && chown -R nginx:nginx /usr/share/nginx/html /var/cache/nginx /var/run /var/log/nginx /etc/nginx/runtime
USER nginx

EXPOSE 3000

CMD ["nginx", "-g", "daemon off;"]
