---
name: co-typescript-strict
description: Conventions for strict TypeScript with ESM NodeNext imports and Zod schemas.
---

# TypeScript Strict Conventions

- Always use `.js` extensions on relative TypeScript imports when `"moduleResolution": "NodeNext"` is enabled.
- Avoid `any`; define explicit interfaces or `zod` schemas at module boundaries.
- Run `npm run typecheck` after every edit to verify there are zero compiler errors.
