# Frontend image: Vite build, then static files served by nginx.
# VITE_* values are baked into the JavaScript at build time, so changing one
# means rebuilding the image. They are public: never pass a secret here.

FROM node:20-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps

ARG VITE_CONTRACT_ADDRESS
ARG VITE_API_URL
ARG VITE_BL_API_URL
ARG VITE_RPC_URL
ARG VITE_CHAIN_ID
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY

COPY index.html ./
COPY src ./src
RUN npm run build

FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
