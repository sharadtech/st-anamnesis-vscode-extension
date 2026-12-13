import { test } from "node:test";
import assert from "node:assert/strict";
import { isNetworkError } from "../src/cloudApi";

test("isNetworkError: MCP errors with numeric codes are not network errors (and do not throw)", () => {
  // Gateway relay: a stale cloud MCP session fails with an McpError (numeric code). The check must
  // return false so viaCloud retries with a fresh session, instead of throwing a TypeError.
  const mcpError = Object.assign(new Error("MCP error -32001: Session not found"), { code: -32001 });
  assert.doesNotThrow(() => isNetworkError(mcpError));
  assert.equal(isNetworkError(mcpError), false);
  assert.equal(isNetworkError({ code: 404 }), false);
  assert.equal(isNetworkError({ code: null }), false);
  // Real network failures still count.
  assert.equal(isNetworkError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), true);
  assert.equal(isNetworkError({ code: "UND_ERR_CONNECT_TIMEOUT" }), true);
  assert.equal(isNetworkError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })), true);
});
