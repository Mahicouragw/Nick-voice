# Nick — one container, one port. Vite's build output is served by the same
# Express process that streams the agent events, so there is no proxy hop and
# no CORS to misconfigure.
FROM node:22-slim

WORKDIR /app
ENV PORT=5173

# deps first so a code change doesn't reinstall the world.
# --include=dev matters: vite/tsc are build tools, and npm omits devDependencies
# while NODE_ENV=production, which used to fail the build with "vite: not found".
COPY package*.json ./
RUN npm ci --include=dev --no-audit --no-fund

COPY . .
RUN npm run build

# only now claim production: from here on, devDependencies are irrelevant
ENV NODE_ENV=production

# runtime state (audit json, render plans) survives a restart if mounted
RUN mkdir -p /app/.data
VOLUME ["/app/.data"]

EXPOSE 5173
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "start"]
