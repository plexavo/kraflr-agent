# From reading to proof

A path through the code that looks exploitable is a lead, with the files and lines that carry it.

To confirm it, reproduce the behaviour on something you own:

- a small harness that calls the affected function with the crafted input,
- the project's own test runner with a new case, built in your session folder or a container,
- a released or prebuilt version that contains the same code (check that it does).

Run a control: the same input through the fixed or unaffected path, and show the difference.

A sparse checkout is often not enough to build a large project. Say what a build needs (folders, disk,
time) and ask the researcher before fetching it all. If it cannot be built, record a proof gap that
names what would settle it. Never test against a system you do not own.
