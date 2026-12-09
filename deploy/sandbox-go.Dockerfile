FROM node:24-alpine AS node

FROM alpine:3.22
RUN apk add --no-cache go git libstdc++ postgresql17 postgresql-pgvector
COPY --from=node /usr/local /usr/local
ENV GOTOOLCHAIN=local
RUN adduser -D -u 1000 sandbox
USER sandbox
