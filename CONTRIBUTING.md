# Contributing to Trance

Thanks for your interest. Trance is an early prototype, so the most valuable contributions right now
are **ideas, use cases and bug reports**, followed by focused pull requests.

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on the approach. The
  architecture is still moving (see [docs/architecture.md](docs/architecture.md)), and a short
  conversation can save you a rewrite.
- Security problems go through private reporting, not issues: see [SECURITY.md](SECURITY.md).

## Setting up

```bash
npm install
npm test            # must pass, and must stay offline
npm run typecheck   # must pass
npm run build       # builds the interface into web/dist
```

Node 22 or later is required. Tests use a scripted model provider, so no API key is needed to work on
the runtime.

## Pull requests

- Keep each pull request to one change, with a clear description of what and why.
- Add or update tests for behaviour you change. Tests must not call real models or the network.
- Follow the existing style: TypeScript in strict mode, small modules, comments that explain *why*.
  Error messages are shown to users and sent back to models, so write them as plain sentences.
- Anything a model produces must still be validated by the runtime. Changes that let model output reach
  the screen, the network, a sensor or storage without passing the policy gate will not be accepted.
- New built-in capabilities must declare every effect they use. See
  [docs/capabilities.md](docs/capabilities.md).
- By contributing, you agree that your contributions are licensed under the
  [Apache License 2.0](LICENSE), as described in section 5 of the licence.

## Code of conduct

Everyone taking part is expected to follow the [code of conduct](CODE_OF_CONDUCT.md).
