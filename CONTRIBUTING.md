# Contributing to homebridge-myalarmcom

Thank you for your interest in contributing! This guide will help you get started.

## Getting Started

1. Fork the repository
2. Clone your fork:
   ```bash
   git clone https://github.com/YOUR_USERNAME/homebridge-myalarmcom.git
   cd homebridge-myalarmcom
   ```
3. Install dependencies:
   ```bash
   npm install
   ```

## Development Workflow

### Checks

Run `npm run lint`, `npm run typecheck` and `npm test` before opening a pull request. The full command list, supported Node versions and testing rules are in [DEVELOPMENT.md](DEVELOPMENT.md#commands).

### Code Style

- Use `const`/`let`, never `var`
- Use async/await over raw Promises
- No semicolons, single quotes, trailing commas in multiline literals. `npm run lint:fix` applies all of this
- Add JSDoc comments for public functions
- Comments explain *why*, not *what*. A comment that restates the line below it is noise; a comment recording the defect or the empirical finding that produced the line is the most valuable thing in this repository
- Follow existing code patterns and the [design principles](DEVELOPMENT.md#design-principles)

### Working Against a Live Account

Alarm.com publishes no consumer API, so behavior is learned by testing against a real account. Read [Capturing fixtures](DEVELOPMENT.md#capturing-fixtures) and [scripts/README.md](scripts/README.md) before you run `npm run probe`. They explain the limits that keep a probe run from locking an account or changing a live security system.

### Making Changes

1. Create a branch named with the same type as your pull request title (`fix`, `feat`, `docs`, …):
   ```bash
   git checkout -b fix/short-description
   ```
2. Make your changes
3. Add/update tests
4. Run the [checks](#checks)
5. Rebuild `dist/`: `npm run build`. It is committed to the repository, and CI fails if it has drifted from `src/`. See [DEVELOPMENT.md](DEVELOPMENT.md#committed-dist).
6. Commit with a descriptive message, including the `dist/` changes

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org). PR titles drive automated releases via release-please, so use prefixes like:

- `feat:` - New feature
- `fix:` - Bug fix
- `docs:` - Documentation only
- `test:` - Test changes
- `refactor:` - Code refactoring

Example: `feat: add night arming support for partitions`

## Pull Request Process

1. Update documentation if needed. Install and the options table are in [README.md](README.md). What the options mean, log lines and troubleshooting are in [docs/README-DETAILED.md](docs/README-DETAILED.md).
2. Ensure CI passes (tests, linting)
3. Request review from maintainers

> `CHANGELOG.md` is generated automatically by release-please from your Conventional Commit / PR titles. Do not edit it by hand. See [RELEASING.md](RELEASING.md).

### PR Checklist

- [ ] Tests added/updated
- [ ] Linting passes
- [ ] `dist/` rebuilt and committed alongside the `src/` change
- [ ] Documentation updated
- [ ] No credentials, cookies or account identifiers in the diff, and every line of any probe output read before it was committed
- [ ] Descriptive PR title (Conventional Commits)

## Adding Device Support

See [DEVELOPMENT.md](DEVELOPMENT.md#adding-device-support) for details on adding support for new Alarm.com device types.

## Reporting Bugs

Use the GitHub issue template. Include:
- Homebridge version
- Plugin version
- Node.js version
- Steps to reproduce
- Expected vs actual behavior
- Relevant logs, with sensitive data redacted (Alarm.com username and password, the `twoFactorAuthenticationId` cookie, session cookies, and system/device identifiers)

## Feature Requests

Open an issue with:
- Clear description of the feature
- Use case / why it's needed
- Any implementation ideas

## Questions?

Open a discussion on GitHub or check existing issues.

---

Thank you for contributing! 🎉
