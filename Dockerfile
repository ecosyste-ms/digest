FROM node:26.14.0-alpine
WORKDIR /usr/src/app

COPY . /usr/src/app

USER node

CMD ["node", "index.js"]