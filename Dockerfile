# نسخة تجريبية (pilot) - Node.js 22 + SQLite مدمجة (node:sqlite)
FROM node:22-alpine

# su-exec لتشغيل التطبيق بمستخدم غير root بعد ظبط ملكية مجلد البيانات
RUN apk add --no-cache su-exec

WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000 \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

# تثبيت الاعتماديات أول (كاش أفضل للبناء)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# كود التطبيق
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY docker-entrypoint.sh ./docker-entrypoint.sh

RUN mkdir -p /data && chown -R node:node /data /app && chmod +x /app/docker-entrypoint.sh

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
