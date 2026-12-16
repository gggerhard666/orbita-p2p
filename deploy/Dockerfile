# Орбита P2P: запуск на любом сервере через Docker (без внешних зависимостей).
# Лежит в deploy/, а не в корне: иначе Railway собирает через Docker и сборка падает (VOLUME там запрещён).
# Сборка: docker compose up -d --build (compose сам берёт этот файл).
FROM node:20-alpine
WORKDIR /app
COPY . .
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node", "server.js"]
