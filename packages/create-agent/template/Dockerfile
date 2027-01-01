FROM ghcr.io/logichuddle/pipeotter-base:0.1.0
COPY . /agent
RUN npm ci --omit=dev
CMD ["pipeotter", "start"]
