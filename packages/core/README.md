# @ooples/token-optimizer-core

The request-pipeline stages and token accounting behind
[token-optimizer-mcp](https://github.com/ooples/token-optimizer-mcp), as a
package other consumers can build on.

It is pure computation over request and response bytes. It opens no server or
outbound connection, writes no files, and has no host, CLI or MCP integration;
a host injects transport and persistence.

| Area | Modules |
| --- | --- |
| Cached-prefix preservation | `pipeline/cached-prefix` -- byte-exact serialisation that keeps the provider-cached prefix untouched |
| Accounting | `accounting/accounting`, `accounting/usage-parser` -- token usage read from the provider's own response (streamed or not) |
| Savings gate | `savings/gate` -- a check with no measured operations fails |
| Transformation ring | `pipeline/transformations` -- bounded log of what was done to recent requests |
| Request-local dedup | `pipeline/response-dedup` |
| Cache keep-warm | `pipeline/keep-warm` -- scheduling only; inert until the host supplies a sender |
| Block compressors | `compress/*` -- JSON (facts, fragments, sections), logs, code, prose, search results, TAP, cross-block and image dedup, and the decoder (`rehydrate`) |

The entry point re-exports the main API; every module is also importable by
subpath, e.g. `@ooples/token-optimizer-core/compress/router.js`.

MIT licensed.
