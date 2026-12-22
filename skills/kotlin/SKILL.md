---
name: kotlin
description: Kotlin-specific regression checks, opted in by a repository through .ntreview.yml.
---

Check nullability changes at Java interop boundaries and platform types, including !! and lateinit access.
For data classes, compare equality, copy and componentN when properties are added, removed or reordered.
For coroutines, check cancellation, structured concurrency, dispatcher changes and exceptions in launch versus async.
Treat default and named parameters, @JvmOverloads, @JvmStatic and binary compatibility of public APIs as contracts.
Check when expressions over sealed types or enums still handle every case without a silent else branch.
