FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install peer@1
COPY server.mjs ./
ENV PORT=9000
EXPOSE 9000
CMD ["node", "server.mjs"]
