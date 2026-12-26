ARG NODE_IMAGE=node:22-alpine@sha256:2c752226d477b4a886378baa95b9af252be59301b725fdb0b7e15208131505a8
FROM ${NODE_IMAGE} AS build
WORKDIR /relay
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# The service has no runtime packages: only Node and the compiled files.
FROM ${NODE_IMAGE}
WORKDIR /relay
ENV NODE_ENV=production PORT=8080
COPY --from=build /relay/package.json ./
COPY --from=build /relay/dist ./dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/main.js"]
