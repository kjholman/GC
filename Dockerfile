FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS run
WORKDIR /app
# LibreOffice (presentations and documents only) turns PowerPoint and Word uploads into PDF,
# so GAIA sees every slide as it looks. Fonts keep the layout faithful.
RUN apk add --no-cache libreoffice-impress libreoffice-writer font-noto ttf-liberation ttf-dejavu
ENV NODE_ENV=production
COPY --from=build /app ./
EXPOSE 3000
ENV NODE_OPTIONS=--unhandled-rejections=warn
CMD ["sh", "-c", "npx prisma migrate deploy && npm start"]
