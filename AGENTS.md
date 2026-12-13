# Agent Development Guide

A file for coding agents.

## Summary

This project is an OMP extension allowing the user to quickly walk through
the unstaged git diff and annotate it with comments for the agent to address.

## Commands

- Formatting: `bun fmt`
- Linting: `bun run lint`
- Typechecking: `bunx tsc --noEmit`
- Testing: `bun run test`

## Directory Structure

- `index.ts`: omp extension entry point
- `lib/`: Source code and unit tests
- `scripts/`: utilities

## E2E Testing

When adding or updating visual, user-facing functionality, verify it with the
pty driver `scripts/omp-pty.ts`.

## Development Guidelines

1. Never commit code. Leave all changes unstaged.
2. Development isn't done until all code is formatted, linting passes, typecheck passes, all tests pass, and tests exist for the changed code.
3. Abide by the following principle as much as possible without sacrificing clarity or correctness: make illegal state unrepresentable.
4. All code needs to be easily testable with automated unit tests.
5. Do not add comments unless they explain what the code cannot.
6. Bump the version in package.json exactly once per local change, choosing the SEMVER component (major/minor/patch) appropriate to the change. If the version has been bumped, don't touch it.
