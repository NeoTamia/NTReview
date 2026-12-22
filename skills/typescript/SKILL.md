---
name: typescript
description: TypeScript-specific regression checks, opted in by a repository through .ntreview.yml.
---

Distinguish undefined, null, empty string, 0 and NaN when a condition, default (?? versus ||) or optional field changes.
Check that type assertions, any and non-null assertions do not hide a runtime shape the code no longer handles.
For async code, look for missing await, unhandled rejections, changed ordering and Promise.all versus allSettled.
Treat exported types, enum values, default exports and JSON shapes as contracts for existing consumers.
Check equality on objects and arrays, mutation of shared references and array methods that mutate in place.
