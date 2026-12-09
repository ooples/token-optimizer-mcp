/**
 * @ooples/token-optimizer-core -- the request-pipeline stages and token
 * accounting behind token-optimizer, packaged for reuse by other consumers.
 *
 * Everything here is pure computation over request and response bytes: no
 * listening server, no outbound connection, no file writes, no host or MCP
 * integration. Hosts inject transport (see `KeepWarmSender`) and persistence.
 *
 * Every module is also reachable by subpath, e.g.
 * `@ooples/token-optimizer-core/compress/router.js`, for the lower-level
 * helpers this entry point does not re-export.
 */

// Pipeline stages.
export * from './pipeline/cached-prefix.js';
export * from './pipeline/transformations.js';
export * from './pipeline/response-dedup.js';
export * from './pipeline/keep-warm.js';

// Accounting from provider-reported usage.
export * from './accounting/accounting.js';
export * from './accounting/usage-parser.js';

// The savings gate rule.
export * from './savings/gate.js';

// Block compressors.
export * from './compress/types.js';
export * from './compress/options.js';
export * from './compress/registry.js';
export * from './compress/router.js';
export * from './compress/rehydrate.js';
export * from './compress/dedup.js';
export * from './compress/images.js';
export * from './compress/json.js';
export * from './compress/json-facts.js';
export * from './compress/json-fragments.js';
export * from './compress/json-sections.js';
export * from './compress/log.js';
export * from './compress/log-periods.js';
export * from './compress/code.js';
export * from './compress/prose.js';
export * from './compress/search.js';
export * from './compress/tap.js';
