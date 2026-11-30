# MoMo managed account identity overlay

This extension binds the username, email and password verified by the MoMo platform to
the existing service-owned native new-api user. The numeric user ID, group,
quota and model tokens stay on the same user. Password login always uses native
`POST /api/user/login`, including its security policy and optional encrypted
password transport. MoMo does not maintain another password database.

The base is the existing MoMo management source derived from new-api commit
`c9c6da2786b6a0912215127e78e28fbc6650c85f`. `integration.json` pins the exact
preexisting management files. It intentionally refuses different sources,
including a clean upstream checkout that lacks the MoMo management extension.
Original project identity, license and security checks remain in place.

Apply from the MoMo repository root, then build in a disposable source copy:

```sh
node scripts/platform-gateway/apply-identity.mjs /absolute/path/to/gateway-source
cd /absolute/path/to/gateway-source
go test ./router -run '^TestMoMoManagedIdentity$' -count=1
go build -o ../new-api .
```

The apply command validates all integration files before writing and accepts
an identical prior application. Do not edit the copied overlay files directly;
change these tracked originals and prepare a fresh disposable source copy.

The private management listener adds these explicitly granted scopes:

| Method | Path | Scope |
| --- | --- | --- |
| GET | `/internal/momo/v1/accounts/{account}/identity` | `identity:read` |
| PUT | `/internal/momo/v1/accounts/{account}/identity` | `identity:write` |

PUT accepts `operation_id` and `purpose` (`register`, `reset` or `rename`).
Registration and password reset accept normalized `email` and `password`;
registration also requires `username`: 3–20 ASCII
letters, digits or underscores, starting with a letter or digit. Surrounding
whitespace is trimmed and the username's case is preserved. Password reset
must omit `username` and keeps the current username and display name.
Username repair requires only `operation_id`, `username` and `purpose: rename`;
the authenticated platform verifies the current password before calling this
private endpoint. Rename updates only native `username` and `display_name` in
one transaction. It preserves the user ID, email, password, authentication
version, active sessions, group, quota and model tokens. Names are compared
case-insensitively against other usernames and email login aliases, including
legacy aliases. An exact operation replay returns the same identity; changing
its username refuses the replay.
Both GET and successful PUT return `external_account_id`, `wallet_id`, `email`
and `username`. New passwords follow native new-api's minimum of eight
Unicode characters and have a 72 UTF-8 byte ceiling. Registration only binds
an existing managed user with an empty email; reset only updates the already
bound email. Registration updates the native username and display name in the
same transaction as the credentials. Username comparisons are case-insensitive
and include existing email login aliases, including legacy usernames equal to
the registration email. Invalid usernames return `400 invalid_username`;
conflicts return `409 username_conflict`. An email already bound to another
user continues to return `409 identity_conflict`.
The platform must verify that email before invoking PUT. Another
native user with that email is never silently attached. Users with elevated
roles, disabled status, enabled TOTP or enrolled passkeys require the native
account security flow and are refused here.

The stored idempotency fingerprint is a domain-separated server-keyed HMAC,
never a password or an offline-testable unsalted password digest. Repeating
the same operation and payload returns the original identity; changing the
username or any other payload field refuses the operation. Registration replay
also checks that the stored username still matches exactly. Native authentication versions advance and
native login sessions are revoked when credentials actually change. Model API
tokens and the wallet remain in place.

This API has no browser or public listener. Enable the scopes only on the
existing isolated management connection; non-loopback access still requires
its existing TLS configuration. The focused test uses a temporary SQLite
database, synthetic emails, no SMTP and no model upstream.
