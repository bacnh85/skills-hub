# Coding Standards

Judgement-call conventions for code review and new changes. Type checks live in `tsc`, and structural checks live in `scripts/check-boundaries.mjs` (`npm run check`).

## Module boundaries & RBAC

- Bind actor-scoped operations through `for(actor)` on domain services so ownership and visibility checks live in one place.
- Return explicit `Result<T>` values from domain operations and map error codes to HTTP status codes at the route edge.

## Transactional atomicity

- Wrap multi-step writes in `withTransaction` (`src/db.ts`); it creates nested savepoints so service calls compose atomically without losing rollback semantics.

## Auth before validation

- Authenticate and authorize requests (`401` / `403`) before validating request bodies (`400`) on protected endpoints.
- Return `404` consistently for missing or purged tokens so existence checks do not leak state.

## Settings provenance

- Report a setting's provenance as database-backed only when the stored value passes validation; when a stored value is invalid, fall back in both effective value and provenance.

## FK safety on snapshot & restore

- Guard optional foreign keys before restoring or replaying historical snapshots: `category_id`, `source_id`, `owner_user_id`, `author_user_id`, `author_token_id`, and `reviewed_by_user_id`.

## Domain types over primitives

- Prefer narrow domain union types (`SkillStatus`, `TokenScope`, `AiJobStatus`, `SyncMode`) over plain `string` or `Record<string, any>` across service boundaries and return payloads.

## Glossary vocabulary

- Use canonical terms from `GLOSSARY.md` (**Hub**, **Catalog**, **Skill**, **Skill Version**, **Pin**, **Source**, **Upstream Sync**, **Token**, **Assignment**, **AI Desk**, **Proposal**, **AI Job**) in code, API messages, and UI copy.
