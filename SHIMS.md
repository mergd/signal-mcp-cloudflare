# Baileys on Workers

Baileys 6.7.24 runs inside the `WhatsAppAccount` Durable Object. The package is pure JavaScript, including its Signal implementation. Baileys 7 is not usable here: it depends on the native `whatsapp-rust-bridge`. 6.7.24 is the newest 6.7 release and includes the fix for [GHSA-qvv5-jq5g-4cgg](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-qvv5-jq5g-4cgg) (a message-spoofing bug in 6.7.21 and earlier). `npm audit` on this lockfile reports no vulnerabilities.

No Baileys file is vendored or patched. `nodejs_compat` provides `crypto`, `buffer`, `stream`, `fs`, `os`, and `path`. Three modules are aliased in `wrangler.jsonc` because the real ones cannot run on Workers. `wrangler deploy --dry-run` bundles this project at about 7.9 MiB (about 1.0 MiB gzip).

## `ws`

Baileys constructs `new WebSocket(url, { origin, headers })` from the Node `ws` package, which opens a TCP socket. Workers have no Node TCP stack. `src/whatsapp/shims/ws.ts` is aliased as `ws`.

The shim uses `fetch` with `Upgrade: websocket` and `response.webSocket.accept()`. `wss://` is rewritten to `https://` first, because Workers `fetch` upgrades an HTTPS request and rejects a `wss:` URL. That path is what allows an `Origin` header. WhatsApp expects `https://web.whatsapp.com`. The platform `WebSocket` constructor adds `permessage-deflate` and does not take this options bag, so the shim does not request that extension.

The constructor yields one microtask before `fetch`, so Baileys can attach `open`, `message`, `close`, and `error` listeners first. Binary frames are re-emitted as Node `Buffer`s. `ping` and `pong` are empty: Baileys keepalive is an application-level `<ping xmlns="w:p">` query on a timer, not a WebSocket ping frame, and the platform answers protocol ping frames itself. `WebSocketServer` and `createWebSocketStream` throw. Proxy agents are ignored.

## `pino`

`lib/Defaults/index.js` imports Baileys' default logger, which calls `pino()`. Pino's transport path imports `worker_threads`. The alias `src/whatsapp/shims/pino.ts` is a silent logger with `child`, `trace`, `debug`, `info`, `warn`, `error`, and `fatal`. The socket is also given that silent logger. Session keys and frames are not written to Workers Logs.

## `child_process`

`lib/Utils/messages-media.js` imports `exec` at load time for thumbnail work. This server never sends media. `src/whatsapp/shims/child_process.ts` invokes the callback with an error.

## Auth state

`useMultiFileAuthState` reads and writes files under `fs/promises`. Those modules are still in the bundle because Baileys re-exports them. Nothing calls them.

`src/whatsapp/auth-state.ts` implements Baileys' `SignalKeyStore` on SQLite. Each creds document and each key id is its own row. The value is JSON, with byte arrays stored as `{ "$b": "<base64>" }` so a `Buffer`'s `toJSON` number-array form is never built. `app-state-sync-key` rows are passed through `proto.Message.AppStateSyncKeyData.fromObject` on read. The JSON is then sealed with AES-256-GCM. The header is a version byte and a 12-byte IV. The additional authenticated data is `WAST|v1|` plus the row name.

`processedHistoryMessages` is trimmed to the last 400 entries on save so the creds blob stays bounded. A history message that is processed again is inserted with `INSERT OR IGNORE`.

While a socket is open, `makeCacheableSignalKeyStore` gets an in-memory cache. Creds updates are saved in order, and the save chain is awaited before a restart or a close, so a reconnect does not load a creds file that missed the last ratchet write.

## Caches

Baileys' default `@cacheable/node-cache` starts `setInterval(...).unref()`. Workers timers do not have Node's `unref`, and a live interval would keep the Durable Object from hibernating after the socket closed. Every cache Baileys would construct is replaced with `src/whatsapp/cache.ts`: a `Map` whose TTL is checked on read.

- signal key cache
- `msgRetryCounterCache`
- `userDevicesCache`
- `callOfferCache`
- `placeholderResendCache`

There is no background timer. The maps die with the socket.

## Left in the bundle on purpose

The Web client version is read with `fetch` from `https://web.whatsapp.com/sw.js` (`client_revision`) and passed as `[2, 3000, revision]`. `fetchLatestBaileysVersion` is not used: it downloads the version file from the Baileys master branch, which is a different major than 6.7. If the fetch fails, Baileys' bundled version is used. `axios` and `music-metadata` still come along with `messages-media.js`. Link previews are skipped by sending `linkPreview: null` and by setting `generateHighQualityLinkPreview` to false, so those paths are not exercised. `jimp` and `sharp` are optional and loaded with a dynamic import inside a function this server does not call. The dry-run bundle resolves without them.

`libsignal` pulls `curve25519-js`, which is plain JavaScript over `Float64Array`, not WASM and not a native addon.

## Socket choices that are configuration, not patches

- `syncFullHistory` is false, and `shouldSyncHistoryMessage` returns true only while the archive is under the message cap. Baileys would otherwise replace an omitted callback with `() => !!syncFullHistory`, which would store nothing.
- `markOnlineOnConnect` is false, so the companion does not advertise itself as online.
- `fireInitQueries` stays on. Baileys uses those queries to finish the offline catch-up.
- `shouldIgnoreJid` drops broadcast and status chats.
- `getMessage` answers retries from the archive with `{ conversation: body }`.
