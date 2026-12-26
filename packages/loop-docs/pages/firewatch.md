## How it runs

An alert comes in. Firewatch finds its Bug Task, or makes one. The same alert again within six hours is noted there, not investigated twice.

An agent looks for the cause and writes it on the Task, with its sources and how sure it is. When the fix is in code, it offers a [Build](/docs/loops/build).

<!-- start -->

## Connect your monitoring

An owner or admin connects it to a Team once. The answer holds a secret, shown once:

```sh
curl -X PUT "$KITMAN_API_URL/v1/workspaces/$WORKSPACE_ID/monitoring-connections/grafana" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"teamId":"<team id>"}'
```

Then post each alert as JSON to `/v1/workspaces/<workspace>/connections/monitoring/grafana/alerts`, with two headers:

| Header               | Holds                                                                          |
| -------------------- | ------------------------------------------------------------------------------ |
| `X-Kitman-Timestamp` | The time, in Unix seconds                                                      |
| `X-Kitman-Signature` | `sha256=` and the HMAC-SHA256 of `<timestamp>.<body>` under the secret, in hex |

See what an alert started, or why it started nothing:

```sh
kitman loop starts
```

## Let it fix things

By default it asks before it builds. A Team can let it start when the cause is in code and it's sure:

```sh
kitman loop input firewatch --team OPS autoFix=true
```

<!-- inputs -->

<!-- outputs -->

<!-- offers -->

<!-- more -->
