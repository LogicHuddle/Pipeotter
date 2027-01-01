FROM pipeotter-base:dev
COPY . /agent
# Packages are not on the public registry. Point the agent at the copies
# already installed in the base image, then install from that lockfile.
RUN npm pkg set dependencies.@pipeotter/runtime=file:/opt/pipeotter/packages/runtime \
 && npm pkg set devDependencies.@pipeotter/testing=file:/opt/pipeotter/packages/testing \
 && npm install --package-lock-only \
 && npm ci --omit=dev
CMD ["pipeotter", "start"]
