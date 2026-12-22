---
name: minecraft
description: Minecraft mod and plugin regression checks, opted in by a repository through .ntreview.yml.
---

Separate client and server code. Check that client-only classes are not loaded on a dedicated server.
Check thread safety: world, entity and inventory access must stay on the main or server thread.
Treat registry names, NBT and data component keys, config keys, packets and permission nodes as persisted contracts.
Old worlds, saved items and configs must still load after the change. Check data fixers and default values.
Look for per-tick work that became expensive, chunk loading from a tick or event handler, and unbounded caches.
Check event cancellation and priority changes, and that commands still enforce the expected permission level.
