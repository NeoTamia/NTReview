---
name: java
description: Java-specific regression checks, opted in by a repository through .ntreview.yml.
---

Check equals/hashCode/compareTo consistency when fields change, and Optional or null handling at API boundaries.
For collections, compare mutability, ordering and concurrent modification before and after the change.
Look for boxed numeric comparisons with ==, integer overflow, and changed exception types on public methods.
For public or protected members, treat signature, visibility, default methods and serialized forms as contracts.
Check resources are still closed on every path (try-with-resources) and that synchronization still covers shared state.
