FROM ghcr.io/logichuddle/doot-base:0.1.0
COPY . /agent
RUN npm ci --omit=dev
CMD ["doot", "start"]
