# Node-local shared MCP and connector runtime

## Goal

A user can configure a shared MCP server or connector once on the hub and let joined nodes execute it locally. This keeps node work independent of hub-side execution latency and avoids repeating setup on every machine.

## Trust and transport boundary

- The existing reliable `team/caps` frame remains a durable, non-secret catalog: names, descriptions, schemas, disabled-tool metadata, and opaque revisions only.
- Runtime configuration is requested by an authenticated Bot shadow through AC `team/act` and returned only to that requesting node. AC's established end-to-end encrypted session protects the response in transit.
- A credential value is sent to a node only if the user explicitly enabled that secret's “Share with node Bots” permission. Secret references in the MCP/connector config do not grant this permission by themselves.
- The node holds resolved runtime configs in memory and passes them to that node's MCP client. Do not persist those configs or resolved values to `state.json`, durable AC frames, logs, audit records, or error text. Hub-imported secret values remain memory-only on the node and are deliberately excluded from every secrets.json write, including optional vault encryption/decryption rewrites. After a node process restart, it reacquires them from the hub over the authenticated channel. Do not claim disk encryption for this in-memory copy.
- Revoking the share switch, deleting/changing the secret, or removing the capability changes the runtime fingerprint. The node refreshes its in-memory snapshot, drops stale configs, and reconciles affected mounts. A node-local same-name secret/capability keeps its established precedence.
- A shared capability may keep the hub-proxy path as a compatibility/failure fallback. That path continues to enforce the Hub shadow Bot's existing secret scope; unshared/revoked values are never exported for local node execution.

## Runtime behavior

1. Hub reconciles shared MCPs and connected connectors as it does today. For each eligible host, retain the resolved config only in memory and track the referenced secret names.
2. The hub includes only a non-secret runtime revision in its catalog frame. The revision changes when the host/config or a referenced secret changes.
3. After the node applies the catalog and is confirmed as an attached node, it asks the hub for the runtime snapshot. The hub filters out any entry whose referenced secret is not explicitly shared to nodes.
4. The node validates each entry against the hub-owned catalog item, connector name, transport, size, and revision; applies configs in memory and locally mounts MCP clients. Per-Bot tool-off policy is preserved.
5. A newer revision replaces the previous snapshot; failure clears stale runtime configs and retries with bounded backoff. Revocation is verified by the node reconciling after receiving the new revision.

## Validation

Use the real AC reliable-link implementation in an isolated Hub/Node fixture, a real MCP client/server where Cordis permits, plus focused tests for node-local execution, explicit sharing, non-shared denial, revocation, per-Bot disable, no plaintext catalog frames, no persisted node-state secrets, duplicate names, and connector sign-in reuse. Full Desktop multi-machine confirmation remains separate from these tests.
