# Contributing to homebridge-myalarmcom

Thanks for helping out. This guide shows you how to get started.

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

Before you open a pull request, run `npm run lint`, `npm run typecheck` and `npm test`. [DEVELOPMENT.md](DEVELOPMENT.md#commands) has the full list of commands, the supported Node versions and the rules for tests.

### Code Style

- Use `const`/`let`, never `var`
- Use async/await instead of raw Promises
- Leave out semicolons, use single quotes, and end multiline literals with a trailing comma. `npm run lint:fix` does all of this for you
- Add JSDoc comments to public functions
- Comments explain *why*, not *what*. A comment that repeats the line below it only gets in the way. A comment that records the bug, or the test on a real account, that led to a line is the most valuable thing in this repository
- Follow the patterns in the existing code, and the [design principles](DEVELOPMENT.md#design-principles)

### Working Against a Live Account

Alarm.com doesn't publish a consumer API, so the only way to learn how it behaves is to test against a real account. Before you run `npm run probe`, read [Capturing fixtures](DEVELOPMENT.md#capturing-fixtures) and [scripts/README.md](scripts/README.md). They explain the limits that keep a probe run from locking an account or changing a live security system.

### Making Changes

1. Create a branch. Start its name with the same type as your pull request title (`fix`, `feat`, `docs`, …):
   ```bash
   git checkout -b fix/short-description
   ```
2. Make your changes
3. Add or update tests
4. Run the [checks](#checks)
5. Rebuild `dist/` with `npm run build`. It's committed to the repository, and CI fails if it doesn't match `src/`. See [DEVELOPMENT.md](DEVELOPMENT.md#committed-dist).
6. Commit with a message that says what you changed, and include the `dist/` changes

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org). release-please makes the releases from the PR titles, so use prefixes like:

- `feat:` - New feature
- `fix:` - Bug fix
- `docs:` - Documentation only
- `test:` - Test changes
- `refactor:` - Code refactoring

Example: `feat: add night arming support for partitions`

## Pull Request Process

1. Update the docs if your change needs it. How to install the plugin and the options table are in [README.md](README.md). What the options mean, the log lines and troubleshooting are in [docs/README-DETAILED.md](docs/README-DETAILED.md).
2. Make sure that CI passes (tests, linting)
3. Ask the maintainers for a review

> release-please writes `CHANGELOG.md` from your Conventional Commit / PR titles. Don't edit it by hand. See [RELEASING.md](RELEASING.md).

### PR Checklist

- [ ] I added or updated tests
- [ ] Linting passes
- [ ] I rebuilt `dist/` and committed it together with the `src/` change
- [ ] I updated the documentation
- [ ] There are no credentials, cookies or account identifiers in the diff, and I read every line of any probe output before I committed it
- [ ] The PR title says what changed (Conventional Commits)

## Adding Device Support

[DEVELOPMENT.md](DEVELOPMENT.md#adding-device-support) explains how to add support for new types of Alarm.com device.

## Reporting Bugs

Use the GitHub issue template, and include:
- Homebridge version
- Plugin version
- Node.js version
- How to make the problem happen
- What you expected, and what happened instead
- The relevant logs, with sensitive data removed (your Alarm.com username and password, the `twoFactorAuthenticationId` cookie, session cookies, and system/device identifiers)

## Feature Requests

Open an issue with:
- A clear description of the feature
- What you'd use it for, and why you need it
- Any ideas for how to build it

## Questions?

Open a discussion on GitHub, or look through the existing issues.

---

Thanks for contributing.
