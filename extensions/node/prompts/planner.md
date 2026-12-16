## Node.js stack

- Without `factory/build` and `factory/run`, the factory builds with `npm install && npm test` and starts `node server.js` from the repository root.
- The shared skeleton's entry file is `server.js` and its build manifest is `package.json`. The loader in `server.js` loads, for example, every `features/*.js` except `*.test.js`. `package.json` has a `test` script that discovers every feature's tests, for example `node --test`, and no `start` script.
