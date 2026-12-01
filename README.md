# Pi Watch

Wait for a result from any tool callable in a Pi session. `watch` returns `{id}` immediately. It checks the source now and then at the selected interval. No model runs just to check the source. When a check matches, the agent receives the selected evidence in a new turn after Pi becomes idle.

Tested with Pi 1.6.0 and Node 24. Install `jq` on `PATH`, then install the extension:

```sh
pi install git:github.com/zenworr/pi-watch@main
```

Start a new Pi session or run `/reload`. To try it without saving it to settings, use `pi -e git:github.com/zenworr/pi-watch@main`. If you previously copied or linked `watch.ts` into Pi's extensions directory, remove that copy before reloading. No MCP adapter or background service is required.

In Code Mode:

```js
return await tools.watch({
  tool: 'read', args: {path: 'status.txt'},
  filter: 'select(startswith("READY"))', intervalSeconds: 10
})
```

`tool` accepts an exact tool name or Code Mode alias. If neither matches, `watch` ignores case when there is only one matching callable tool. For example, `Bash` can select `bash`. If more than one tool matches, use an exact name from the error message.

For an MCP inbox, send the message **once**. Use the actual history tool name, arguments, and result shape from your server. For example, if it accepts `channel` and `oldest` and returns `structuredContent.messages`:

```js
return await tools.watch({
  tool: 'mcp__slack__history', args: {channel: channelId, oldest: sentTimestamp},
  filter: `.structuredContent.messages[] | select(.user == ${JSON.stringify(alexId)}) | {ts, text}`,
  intervalSeconds: 60
})
```

`filter` is a jq expression. Its input is the tool's Pi `structuredContent` if available, otherwise its text as a JSON string. For native MCP the input is a `CallToolResult`, so `.structuredContent` in the filter means the server's structured payload. Some servers instead return JSON text in `.content[0].text`; use `fromjson` there. Use `select(condition)` to wait, not `condition` alone: `empty` and `null` mean “no match”; the first other output, **including `false`**, wakes the agent. Prefer a small result. A filter has 5 seconds and a 64 KiB output limit. Wake text above 8,192 characters is truncated.

- `intervalSeconds` defaults to 60. The interval starts **after** the previous check completes. `timeoutSeconds` is an optional deadline for the whole watch; omit it for no deadline.
- `watch_list({})` returns `{watches: [{id, tool, ready}]}`. `watch_cancel({id})` stops future checks and suppresses a wake that has not been submitted. Cancellation requests an abort but cannot undo tool side effects. Choose a tool you can safely call more than once. For example, read the inbox on each check; do not send the original message again.
- A tool error, filter error, or timeout ends the watch and reports why. No automatic retry of a failed call. If a service asks you to slow down, rearm after its retry period. A paginated source must return the target in the queried page. This is a sample, not a durable event log.
- Watches belong to the current session and branch. Closing, reloading, switching sessions, or navigating the session tree clears them. Multiple results ready together can share a wake. Pi accepts wake requests asynchronously: a failed provider call is not a confirmed delivery to a model.
- While any watch is still checking, it asks Pi to refresh an eligible prompt cache at Pi’s next warming decision. Refreshes can use quota. Stock Pi 1.7.0 keeps its 30-minute idle limit. With the optional [Pi 1.7.0 core patch](patches/pi-1.7.0-pending-warming.patch), a checking watch uses the one-hour limit from the last real model request. Checks do not reset that clock or keep the turn open. When the last check ends, normal idle policy resumes, even if a result still awaits delivery. Neither version starts a stopped warmer. The patch is for builders: apply it with `git apply` in a clean Pi `v1.7.0` source checkout before building. Installing this extension does not patch Pi.
- Source calls use Pi's nested tool API, including its validation and hooks. Background checks do not add transcript messages for each sample. Individual background calls are not guaranteed to appear in the registration call's saved usage or nested-call history.

## Status for other Pi extensions

Subscribe to `pi-watch:status:changed:v1` on Pi's event bus, then request the current snapshot. The request returns state through its callback even if no watch has changed. If pi-watch is not loaded, there is no response.

```ts
const sessionId = ctx.sessionManager.getSessionId();
const receive = (status) => {
  if (status.sessionId === sessionId) showCount(status.active);
};
const unsubscribe = pi.events.on('pi-watch:status:changed:v1', receive);
pi.events.emit('pi-watch:status:request:v1', {sessionId, respond: receive});
// Call unsubscribe() when the consumer is disposed.
```

Each snapshot contains `{sessionId, active, watches}`. Each watch has `{id, tool, ready, intervalSeconds, startedAt}` (Unix milliseconds). `active` counts watches still checking. A `ready` watch has stopped checking and is waiting to deliver its notice. Changes are emitted on registration, completion, removal or reset, not on each poll. Snapshots contain no tool arguments, filters, or results. They are notifications, not a durable history.

## Verification

In a development checkout, run `npm install --no-save @earendil-works/pi-coding-agent@1.6.0 @earendil-works/pi-ai@1.6.0 typebox@1.3.27`. Then `npm test` runs lifecycle and real SDK routing tests with no model requests. `node test/eval.mjs file` and `node test/eval.mjs mcp` are opt-in real-agent evals. They use the local Pi OpenAI Codex subscription, an isolated workspace, and either a file or a local stdio MCP server. The harness changes the source only after the agent settles, then checks whether the agent returns a new random value without a second prompt. No Slack account is used.
