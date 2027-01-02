# Yoyo Collection — production image.
# Debian "slim" (not Alpine) so sharp's prebuilt binaries install cleanly; the
# database uses Node's built-in node:sqlite, so there's nothing native to build.
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

# Install deps first for better layer caching.
COPY package*.json ./
RUN npm ci --omit=dev

# The app's files stay owned by root: the entrypoint below runs as root, so the
# `node` user must not be able to change it. It only needs to read them (the
# find is for source folders copied with private permissions).
COPY . .
RUN find . -path ./node_modules -prune -o ! -type l ! -perm -o=r -exec chmod a+rX {} +

# Keep the database and photos on a mounted volume so they survive rebuilds.
ENV DB_PATH=/data/yoyos.db
ENV UPLOAD_DIR=/data/uploads
RUN mkdir -p /data/uploads && chown -R node:node /data
VOLUME ["/data"]

EXPOSE 3000
# The app runs as the unprivileged `node` user. The entrypoint starts as root
# just long enough to give `node` a data volume an older image left owned by
# root (a plain `USER node` would leave those installs unable to write).
ENTRYPOINT ["sh", "/app/docker-entrypoint.sh"]
CMD ["node", "server.js"]
