# Development

Rules for contributions (also for AI agents) are in [AGENTS.md](AGENTS.md).

## Getting started

```bash
npm install
npm run dev-server -- setup --adminPort 8110
npm run dev-server -- watch
```

The admin interface is then available at http://localhost:8110/.

| Command | Description |
| --- | --- |
| `npm run build` | Compiles `src/` into `build/` |
| `npm run check` | Type-check |
| `npm run lint` | ESLint |
| `npm test` | Unit tests and checks of the package files |
| `npm run test:integration` | Starts the adapter in a real js-controller against the mock server |
| `npm run translate` | Translates new texts. Check the result: it also translates commands such as `/password` |

## Structure

| File | Purpose |
| --- | --- |
| `src/main.ts` | States, `sendTo` commands, who may control ioBroker, other adapters |
| `src/lib/types.ts` | `SignalBackend`: everything the adapter needs from a server |
| `src/lib/restApi.ts` | The backend for signal-cli-rest-api |
| `src/lib/envelope.ts` | Reads the events of signal-cli |
| `src/lib/recipients.ts` | Users, contacts and groups: names, IDs and rights |
| `src/lib/questions.ts` | Open questions and their answers |
| `src/lib/smartText2command.ts` | The commands of smart-text2command and its questions |
| `src/lib/media.ts` | Reads the files to send |
| `src/lib/help.ts` | The answer of `help`. Keep it in sync with `processMessage` in `main.ts` |
| `docker-compose.yaml` | The container that the adapter runs with `@iobroker/plugin-docker` |
| `test/lib/mockServer.js` | A small signal-cli-rest-api for the tests |

The integration tests keep their js-controller in `<temporary folder>/test-iobroker.signal`. After a change of `common` or `native` in `io-package.json` delete the folder `iobroker-data` in it, otherwise the instance starts with the old default settings.

## Another backend

signal-cli can also run as a daemon with JSON-RPC, without signal-cli-rest-api. To support it, implement `SignalBackend` and select it in `createBackend()` in `src/main.ts`. The events have the same format, so `envelope.ts` can be used again. IDs of groups have the format of signal-cli-rest-api everywhere else in the adapter (`toGroupId()`).

## Test with a real server

The automatic tests use a mock server and no real account. Before a release, test with a real one: link an account, send and receive a text, a picture and a voice message, ask a question as a poll, stop and start the container. Also let the adapter run the server in Docker once.
