FROM doot-base:dev
COPY . /agent
# Packages are not on the public registry. Point the agent at the copies
# already installed in the base image, then install from that lockfile.
RUN npm pkg set dependencies.@logichuddle/doot-runtime=file:/opt/doot/packages/runtime \
 && npm pkg set devDependencies.@logichuddle/doot-testing=file:/opt/doot/packages/testing \
 && npm install --package-lock-only \
 && npm ci --omit=dev
CMD ["doot", "start"]
