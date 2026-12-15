# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

### Package Management

- Use the exact Bun canary build in `.bun-version` for package management, formatting and linting; the release workflow uses npm only to publish the packed tarball through trusted publishing
- Verify synchronized runtime declarations: `bun run check:bun-version` (regressions: `bun run test:bun-version`)
- Install dependencies: `bun install`
- Build: `bun run build`
- Run tests: `bun run test`
- Run linting: `bun run lint`
- Fix linting issues: `bun run lint:fix`
- Format code: `bun run format`

### Development Workflow

- Pre-commit checks: `bun run pre-commit`
- Watch mode: `bun run dev`
- Clean build artifacts: `bun run clean`
- Build artifact tests: `bun run test:build`

### Code Generation

- Generate SDK (types, resources, tests, mock data): `bun run sdk:generate`
- Fetch fresh API samples (requires `COMIC_VINE_API_KEY` env var): `bun run samples:fetch`
- After generating, run `bun run format` to normalize formatting

## Architecture Overview

This is a single-package TypeScript library (`comic-vine-sdk`) for the Comic Vine API. HTTP, caching, deduplication, and rate limiting are delegated to `@http-client-toolkit/core`.

### Project Structure

- **`src/`** - All source code
  - **`src/resources/`** - Resource classes (character, issue, volume, etc.)
  - **`src/http-client/`** - URL builder, status codes, and toolkit adapter hooks
  - **`src/types/`** - TypeScript type definitions
  - **`src/errors/`** - Domain-specific error classes
  - **`src/utils/`** - Utilities (case conversion, etc.)
  - **`src/options/`** - Options validation with Zod
- **`build-tests/`** - Build artifact validation tests (ESM, CJS, exports, all 19 resources)
- **`scripts/`** - Code generation scripts
  - **`scripts/generate-sdk.ts`** - Orchestrator entry point for generating all SDK code
  - **`scripts/fetch-samples.ts`** - Fetches sample API responses (needs API key)
  - **`scripts/generate-sdk/`** - Generator modules (pure functions, no I/O)
- **`samples/`** - Input data for code generation
  - **`samples/config.json`** - Resource config with sample URLs
  - **`samples/api-data/`** - Sample API response JSON files (38 folders)
  - **`samples/code-comments/`** - Extracted property descriptions
  - **`samples/documentation.html`** - Scraped Comic Vine API docs

### Key Architecture Patterns

#### Resource-Based API Structure

- Each Comic Vine resource (character, issue, volume, etc.) has its own class in `src/resources/`
- Resources inherit from `BaseResource` and implement `list()` and `retrieve()` methods
- Type definitions are organized by resource with separate types for list items and detail responses

#### Toolkit Integration via Hooks

- `@http-client-toolkit/core` provides the HTTP client with caching, deduplication, and rate limiting
- Three adapter hooks in `src/http-client/hooks.ts` connect the toolkit to Comic Vine:
  - `comicVineResponseTransformer` - converts snake_case API responses to camelCase
  - `comicVineResponseHandler` - maps Comic Vine status codes to domain errors
  - `comicVineErrorHandler` - maps HTTP errors (401, etc.) to domain errors
- Store interfaces (`CacheStore`, `DedupeStore`, `RateLimitStore`) come from `@http-client-toolkit/core`
- Store implementations come from separate packages (`@http-client-toolkit/store-memory`, etc.)

#### HTTP Client Architecture

- `HttpClient` from `@http-client-toolkit/core` handles all API communication
- `UrlBuilder` constructs Comic Vine API URLs with proper parameter formatting
- Domain error classes extend `HttpClientError` from the toolkit

### TypeScript Conventions

- Never use `any` type - always use proper TypeScript types
- Use `unknown` only when genuinely unknown (e.g., JSON parsing) and always narrow with type guards
- Avoid type assertions (`as`) - use type guards instead
- All resources have detailed type definitions for both list and detail responses

### Testing Strategy

- Uses Bun's built-in test runner (`bun:test`) for unit testing
- Comprehensive test coverage with mocked API responses in `src/__mocks__/`
- Bun fetch spies for HTTP request fixtures, with URL and response-consumption assertions
- Each resource and utility has corresponding `.test.ts` files
- Tests focus on type safety, error handling, and API contract compliance

### Build System

- Build on Node 24 LTS (24.11+) with standalone tsdown for ESM/declarations and esbuild for the CommonJS wrapper
- Support Node 22 and newer at runtime (`engines.node: >=22.0.0`); test built and packed output on Node 22 and 24 LTS
- Bun for source typechecking; TypeScript 7 for declaration generation; TS6 compatibility API for tooling and consumer checks
- Public declaration checks run under both TS6 and TS7
- Output in `lib/` directory
- Build configuration is in `tsdown.config.ts`, formatting in `bunfig.toml`, and linting in `.oxlintrc.json`
- Keep `.bun-version` and both `packageManager` declarations identical. Renovate groups them for a deliberate canary unfreeze; runtime updates remain manual until native linting is verified. Renovate uses released Bun 1.4.4 for lockfile generation because Containerbase cannot install the npm-only canary.
- Tests import from `bun:test`; do not add Vitest or Vite+ dependencies
- Keep Bun `minimumReleaseAge = 86400` and the release-age scanner, including strict frozen-lock enforcement and rejection of missing publication dates. The explicitly listed owner-maintained `@http-client-toolkit/*` packages are exempt; their third-party dependencies still wait. Add new owned packages to the explicit Bun exclusion list and mirror the policy in Renovate and packed-consumer validation.

### Code Generation Architecture

- `scripts/generate-sdk.ts` is the orchestrator that reads `samples/config.json` and `samples/api-data/`
- Generator modules in `scripts/generate-sdk/` are pure functions (take input, return strings/objects)
- The orchestrator handles all file I/O; generators never read or write files
- Pipeline: sample JSON → infer type graph → apply comments → apply common types → apply overrides → emit TypeScript → write to `src/`
- Key generator modules:
  - `sample-inferrer.ts` — infers `InferredTypeGraph` from sample JSON (types, nullability, arrays, enums, index signatures)
  - `type-emitter.ts` — walks type graph and emits TypeScript source with imports, interfaces, enums
  - `comment-injector.ts` — applies JSDoc descriptions from API documentation HTML
  - `common-types-generator.ts` — replaces nested types matching shared shapes (Image, Death, ApiResource, etc.) with common type imports
  - `type-overrides.ts` — applies known type overrides where sample data is ambiguous (hasStaffReview, aliases)
- Also generates: resource classes, tests, mock data, barrel files, ResourceType enum
- Running `bun run sdk:generate && bun run format` should produce zero `git diff` on `src/`

### Required CI and release pushes

Main requires both validation matrix jobs, docs, and both dependency inventory jobs, all emitted for every PR. Do not require release, deployment, scheduled audit, or path-filtered jobs. Release version changes go through ordinary pull requests. Publish only from merged version commits after CI succeeds on that commit, and push the tag before npm publication. The release workflow uses GITHUB_TOKEN and does not require a deploy key. See RELEASING.md for preparation and recovery.
