# Contributing to @voice-infra-mcp

Thank you for your interest in contributing!

## Development Setup

```bash
git clone https://github.com/Sujith8257/repovoice.git
cd repovoice
npm install
npm run build
npm run test

# Python SDK
cd packages/sdk-python
pip install -e ".[dev]"
pytest -v
```

## Commit Convention

We follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat:     new feature
fix:      bug fix
docs:     documentation changes
test:     adding or fixing tests
chore:    build, deps, tooling
refactor: code change without feature/fix
perf:     performance improvement
```

Examples:
- `feat(gateway): add per-tool rate limiting`
- `fix(cli): resolve path on Windows`
- `docs: update quick start example`

## Pull Request Process

1. Fork the repo and create a branch: `git checkout -b feat/my-feature`
2. Make your changes with tests
3. Ensure `npm run build && npm run typecheck && npm run test` all pass
4. Open a pull request with a clear description

## Reporting Issues

Please open a GitHub issue with steps to reproduce, expected vs. actual behavior, and your environment.
