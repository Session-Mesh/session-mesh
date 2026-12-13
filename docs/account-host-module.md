# Hosted account module

A hosted page opts into its account module by adding this public marker to the page head:

```html
<meta name="mesh-account-host-module" content="/static/account-host-connector.js">
```

The value must be a same-origin path under `/static/`. The page entry validates the value and
imports it only when the user opens Account. The imported module must export an async-capable
`start` function:

```js
export async function start({MeshUI, dispatchReady, resolveRunnerPairing, onRunnerFollow}) {
  // Start the hosted account experience with the public MeshUI API.
  // Call dispatchReady() only when the terminal transport is connected.
}
```

Without the marker, the page starts the local Mesh UI and wires its local sign-out controls as
before. With the marker, it never starts local polling. An invalid path, failed import, missing
`start` export, or rejected startup shows the existing transport-unavailable message and does not
fall back to the local UI. `dispatchReady()` marks the hosted transport connected in the shared
status area. A restored account session or a pending runner selection does not
make a terminal transport connected. The public `account-host-connector.js`
restores the account session and enables discovery in the Account panel. The
optional `resolveRunnerPairing(runner, signal)` callback returns an independently
provisioned `RTCCertificate`, explicit protocol and scoped request callback.
For `legacy-exact`, the record also contains the exact session incarnation. For
`inventory-v2`, the Account panel shows the direct peer inventory and asks the
user to choose a session or cancel. `onRunnerFollow(connection)` receives the
read-only transport and selected session after its WebRTC channel opens. The
product page does not provide a pairing record or transport consumer yet, so
runner selection fails closed; an administered lab may provide those from an
out-of-band pairing record. `dispatchReady()` remains the host's responsibility
after it attaches the transport. Hosted packages provide the module at the
marked public same-origin path.
