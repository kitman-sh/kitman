# Call only public addresses for hosts a Workspace names

- Status: Accepted
- Date: 2026-10-18

## Context

A Workspace admin names a self-managed code host. The API calls it to test the connection, discover repositories and deliver ChangeRequests. For a GitLab Deploy Binding, the same host is the CI token issuer, and the API fetches whatever `jwks_uri` its discovery document returns. The setup checks fields the admin sets themselves: `administratorOwned`, `allowedHosts` and `tls.verified`. It refuses only literal loopback names. Nothing checks the address a host resolves to, so the API can be made to call services on its own network.

The API also reads each provider response whole, under a timeout but without a size limit. A custom CA reference can name any of the API's environment variables or secrets.

## Decision

- **One HTTP client makes every control-plane request to a code host, a CI token issuer or a JWKS.** It:
  - requires `https` and verified TLS;
  - resolves the host and refuses loopback, private, link-local, shared (CGNAT), unique-local, multicast and reserved addresses;
  - checks each redirect the same way;
  - stops reading a response past 10 MiB and fails the request.
- **The operator allows a self-managed host on a private network by name,** in the API's configuration. The refusal names that setting.
- **A JWKS comes from its issuer's own origin.**
- **Self-managed connections drop `administratorOwned`, `allowedHosts` and `tls.verified`.** They protected nothing, since the person setting up the connection sets them, and TLS verification is always on.
- **A custom CA reference names a variable that starts with `KITMAN_CODE_HOST_CA_`.**

## Consequences

- Connecting a self-managed code host asks for less.
- An operator whose code host has only a private address adds its name to the API's configuration once.
- The address check runs before the connection opens. A DNS answer that changes in between still has to pass TLS verification for the host's name.
