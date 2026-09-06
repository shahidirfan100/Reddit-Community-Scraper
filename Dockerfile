# HTTP-only image for the Arctic Shift Reddit data provider.
FROM apify/actor-node:22

# Copy dependency metadata first to speed up rebuilds.
COPY --chown=myuser:myuser package*.json Dockerfile ./

# impit installs its platform-native Rust binary through optional dependencies.
RUN npm --quiet set progress=false \
    && npm install --omit=dev \
    && node -e "import('impit').then(() => console.log('impit native module verified'))" \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev --all || true) \
    && echo "Node.js version:" \
    && node --version \
    && echo "NPM version:" \
    && npm --version \
    && rm -r ~/.npm

COPY --chown=myuser:myuser . ./

CMD ["npm", "start", "--silent"]
