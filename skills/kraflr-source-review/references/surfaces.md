# Choosing where to look

Pick a surface before a folder. Ask what an attacker can send, and who handles it.

| Kind of software | Where data crosses a boundary first |
|---|---|
| Browser or engine | scripts and WebAssembly, parsers (markup, images, fonts, media), process-to-process messages |
| Server or framework | routing, request parsing, authentication and session code, authorization checks, file and URL handling |
| Library | the public API, parsers and decoders, anything that takes a length, offset or path from the caller |
| Command line tool | arguments, configuration files, archives it extracts, network responses it trusts |

For each surface write down, in the application profile:

- the entry point (file and function),
- who can reach it (anonymous, authenticated, local, another process),
- what it is trusted to have checked, and what checks it itself,
- where the privilege boundary is.

Then follow data from the entry to the dangerous operation: memory writes and lifetimes, queries,
command execution, path joins, deserialisation, authorization decisions. At each step note what
constrains the value. A missing constraint is a hypothesis; a constraint you found is a named control
and belongs in the coverage ledger.
