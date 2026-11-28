# Domain docs

## Reading domain context

Use [CONTEXT-MAP.md](../../CONTEXT-MAP.md) to select glossary entries and decisions for the affected domain. Read complete entries and follow the terms they depend on; unrelated entries can stay unloaded.

The glossary defines product language and contracts, including intended behavior. Check the relevant implementation and tests to establish what exists today. Surface a conflict between a requested change, the glossary, an ADR, and the implementation with the specific evidence.

## Updating domain context

- Keep one canonical definition per term in [CONTEXT.md](../../CONTEXT.md); preserve existing heading anchors when practical.
- Put commands and implementation navigation in [development guidance](development.md) or the context map. Keep new glossary definitions focused on domain meaning; record detailed behavior and tradeoffs in the relevant spec or ADR.
- Add package-specific context only when its vocabulary differs from the shared platform vocabulary, then link it from the map.
- For a new ADR, use a unique full filename in [docs/adr](../adr/) and identify any decision it supersedes. Existing numeric prefixes can collide.
