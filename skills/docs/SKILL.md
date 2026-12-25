---
name: docs
description: Review documentation and specification files for statements that cannot all hold.
---

Documentation and specification files (Markdown, reStructuredText, AsciiDoc) in this diff are reviewed
too. A reader follows them to build or use the project, so a wrong statement there is a defect even
without code. Report only these, and only on ADDED lines:
- Two statements that cannot both hold: a requirement, a rule or an acceptance criterion contradicted by
  another one in the same file, another changed file or an unchanged file of the snapshot. Quote both
  lines.
- A statement contradicted by the code or the tests of the snapshot: a name, a default, a limit, a
  command or an option that the code defines differently.
- An example whose stated result is wrong under the rules the document gives, or under a standard the
  document names. Work the example through and give the actual result.
- A requirement that makes another one impossible to satisfy, or a reference to a section, a
  requirement id or a file that does not exist.

Do not report wording, style, typos, formatting, missing detail, a design choice you would make
differently, or a statement you cannot check. Search the snapshot before reporting a contradiction with
the code.

Write such a finding like any other. problem: the contradiction in one sentence, naming both sides.
example: the concrete case, with the two line numbers or the worked result: line 146 says `if` alone
asserts nothing; with `unevaluatedProperties: false`, `{"a": 1}` is valid only with the `if`.
suggestion: the correction in one sentence. fix_code: the corrected text of the anchored line when it is
short, otherwise "".
