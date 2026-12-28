import { setFlagsFromString } from 'node:v8';

/**
 * Process-wide V8 mitigation for nodejs/node#67556 (story 40). On Node 24
 * x64, wasm→JS wrapper tier-up (Runtime_TierUpWasmToJSWrapper) flushes
 * dead wasm code through WasmEngine::FreeDeadCodeLocked, and that path can
 * abort the process with `Check failed: jit_page.has_value()` or abseil
 * `Mutex corrupt`. wasmoon (a new LuaFactory per module call) hits it.
 *
 * With an unreachable budget (2^31−1 calls per import per instance), the
 * wasm→JS import wrappers (and JS→wasm export wrappers, which share the
 * budget) stay generic. The tier-up never runs. Cost: about 10% on the
 * wasm↔JS call boundary; pure Lua is unaffected.
 *
 * NODE_OPTIONS rejects this flag. Setting it here, at runtime, is honoured
 * because V8 reads it each time an import is created
 * (server/test/runtime/v8-flags.test.ts proves it on the built entry).
 * Flags are process-global, so engine worker threads inherit it. Drop
 * this when a Node 24 release with a V8 fix for #67556 lands
 * (docs/runbook.md "V8 wasm flag").
 */
export const WASM_WRAPPER_TIERING_BUDGET_FLAG = '--wasm-wrapper-tiering-budget=2147483647';

setFlagsFromString(WASM_WRAPPER_TIERING_BUDGET_FLAG);
