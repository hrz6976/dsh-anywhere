Principles
Non sunt multiplicanda entia sine necessitate.
Choose the simplest implementation that fully meets the current requirements. Avoid speculative abstractions, configuration and indirection.
Do not preserve backward compatibility unless being told to. Remove obsolete paths instead of adding compatibility layers, fallbacks or migrations.
Grow the system in layers. Start from the smallest version that works end to end, and add each capability on top of a product that already works. Never trade a working product for unfinished complexity.
Keep components modular and concerns clearly separated.
Use the dependencies already in the project before writing your own code or adding packages. Check a library's documentation and types before assuming it lacks a capability. Add an established, well-maintained library when it reduces overall complexity or improves reliability; do not reimplement common functionality without a clear reason.
Make architectural decisions for the long term. Do not accept a stopgap that only works for now and is meant to be replaced later.
Patches minimal to the vendored upstream.