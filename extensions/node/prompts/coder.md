## Node.js stack

Without `factory/build` and `factory/run`, the sandbox builds with `npm install && npm test` and starts `node server.js` from the repository root. The mutation step runs Stryker over the changed JavaScript and TypeScript files and fails the build under a 60% score.
