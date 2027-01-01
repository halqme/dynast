# Repository Guidelines

## Project Structure

Dynast runs agent graphs written as TypeScript functions. Start with `src/index.ts` for the public API and `src/main.ts` for the CLI. Agent integrations live in `src/agents/`, graph validation and execution in `src/graph/`, shared runtime services in `src/runtime/`, command helpers in `src/cli/`, and terminal interfaces in `src/terminal/`. Keep the Markdown guides in `src/skills/` and examples in `README.md` in sync with user-facing changes.

Tests live in `test/`. The separate harness in `test/break/` exercises interrupted runs. Builds write generated files to `dist/`.

## Development Commands

Use Bun 1.5 or later. Run `bun install` from the repository root.

- `bun run dev --help` shows CLI usage directly from source.
- `bun run check` runs linting, formatting checks, type checking, and tests. Run it before opening a pull request.
- `bun run format` formats the repository in place. Review the diff for unrelated edits.
- `bun run build` generates TypeScript declarations and compiles the CLI to `dist/dynast`.

## Coding Style

Use strict TypeScript and ES modules. Include the `.ts` extension in relative imports and mark type-only imports with `type`. Follow the existing two-space indentation, double quotes, and semicolons. Use camelCase for functions and variables, PascalCase for types, and lowercase filenames with hyphens between words, such as `agent-skills.ts`. Run `bun run lint` to check for warnings and errors.

## Testing

Use `bun:test` and name suites `test/<feature>.test.ts`. Describe observable behavior in each test name. For a graph validation fix, add a regression case to `test/check.test.ts` and run `bun test test/check.test.ts`. Run the full suite with `bun test`. To verify the compiled CLI after building, run `DYNAST_BIN="$PWD/dist/dynast" bun test test/check.test.ts`.

## Commits and Pull Requests

Follow the history’s short, lowercase, imperative subjects, such as `feat: let a step be stopped by its AbortSignal`. Use `test:` for test changes and `chore:` for maintenance.

In the pull request, explain the behavior change, link related issues, and list the checks you ran. For terminal UI changes, include a before-and-after transcript or screenshots.
