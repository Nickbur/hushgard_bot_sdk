# Contributing

This repository is open source under the [Apache License 2.0](LICENSE).

## Before you start

- Security issues never go into a public issue. Follow [SECURITY.md](SECURITY.md) instead.
- Bugs and questions: open a GitHub issue.
- A pull request is merged only after you sign the [Contributor License Agreement](CLA.md). The CLA Assistant bot asks you to sign it on your first pull request.

## What a good pull request looks like

- One focused change, explained in the description.
- The cryptography comes from `@nickbur/hushgard-crypto`. A change that brings in a primitive or a protocol of its own won't be merged.
- Nothing the server says is trusted without a check. A change that loosens a check says why.
- Tests travel with the code: new behaviour comes with tests, changed behaviour updates them. The coverage gate is 90% for every metric and 80% for every file.
- `npm run build` passes locally: formatting, lint, the text check, types, tests with coverage and the compile to `dist/`. `npm run fix` applies the Prettier and ESLint fixes.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`type(scope): subject`), and a hook checks them.

`src/testing/fakeNode.ts` is a node for tests: the bot API and the file storage in memory, with people who use the real cryptography.
