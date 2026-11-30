# Security

Trance runs code that models write, holds a camera, a microphone and a paid model account, and can be
reached from other devices. Security reports are very welcome.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private vulnerability reporting instead: on this
repository, open the **Security** tab and choose **Report a vulnerability**. Include what you did, what
happened, and the commit you tested. We aim to acknowledge reports within a week.

Trance is an early prototype (0.x). Fixes go into the latest commit on `main`; there are no maintained
release branches yet.

## Threat model

What Trance is designed to protect, and what it is not.

### In scope

- **Generated code is untrusted.** Capabilities written by a model run only in QuickJS compiled to
  WebAssembly, one fresh engine per call, with memory, stack and time limits. They have no ambient
  authority: no files, environment, timers, modules or other capabilities, and only the host calls
  they declared. An escape from the sandbox, or a generated capability doing something it did not
  declare, is a vulnerability.
- **Network access from generated code** goes only to declared hosts, over HTTPS on port 443, and never
  to private, loopback, link-local or other non-public addresses. Addresses are checked as the
  connection is made, so DNS rebinding does not get around it. No cookies or authorization headers are
  sent and redirects are not followed.
- **Models cannot widen their own permissions.** Every plan step goes through the policy gate. Sensors,
  the network and irreversible actions ask the user. Nothing a model writes changes a grant.
- **Surfaces cannot send data out.** Surfaces are pure data validated against the A2UI catalog. The
  interface is served with a Content Security Policy that only allows loading from the runtime itself,
  so an image or link in a surface cannot be used to send data to another host.
- **Access control.** Only the machine running Trance may use it without the access key, and only under
  a loopback host name (`localhost`, `127.0.0.1`, `[::1]`) with no proxy headers. Every other device,
  tunnel or proxy needs the key. WebSocket connections are refused unless they come from the runtime's
  own page, so other web sites open in your browser cannot drive it.
- **Secrets.** The model provider key is read from the environment or from `data/secrets.json` (mode
  0600). It is never logged, never sent to the interface and never visible inside the sandbox.

### Out of scope, or known limits

- **Prompt injection.** Text a model reads (web pages fetched by a capability, what is on screen, your
  own requests) can steer what it proposes. The policy gate and sandbox limit what a steered model can
  *do*; they cannot stop it from proposing something unhelpful within what you have allowed. Read
  approval requests before allowing them, and prefer "allow once".
- **Anyone with the access key, or with a shell on the machine, is you.** They can use the camera
  through the interface they are holding, spend model credit and read everything in `data/`.
- **Data at rest** in `data/` is not encrypted. Protect it like any other file in your home directory.
- **Built-in capabilities are trusted code** and run in-process.
- **Denial of service** by an authorised user, for example by asking for very large plans, is not
  defended against beyond the per-call limits above.
- **Running on a shared or public server** is not a supported configuration yet. If you put Trance on
  the internet, set `REQUIRE_KEY=1`, terminate TLS in front of it, and set a long random `ACCESS_KEY`.

## Hardening checklist for operators

- Keep the default `HOST=127.0.0.1` unless you need other devices; prefer a tunnel over `HOST=0.0.0.0`.
- Behind a tunnel or reverse proxy, set `REQUIRE_KEY=1`.
- Use a provider key with a spending limit.
- Remove capabilities you no longer use: say "remove the capability called ..." or delete `data/`.
