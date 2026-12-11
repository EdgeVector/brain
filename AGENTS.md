## Keep generated output out of Git

- Do not commit raw logs, samples, request/reply dumps, generated receipts, or build artifacts.
- The CI summary and artifacts are the validation record. Link the run in the PR.
- Keep secrets out of all output.
- The required `generated-evidence` check enforces this
  ([policy](https://github.com/EdgeVector/.github/tree/main/generated-evidence)).

## No tests

This repository has no test suite. Do not write, add, or restore tests or test
coverage requirements. Use the non-test build, format, lint, secret and
deployment checks.

## Schema-owned values and alternate keys

New designs use one schema with fields marked as alternate keys for the same records. Brain sends no key value: LastDB computes the entries from the record.
Canonical field reuse supplies definitions, not shared record values.
Preserve existing schemas until an explicit conversion. Keep record order, cursors, complete membership, and primary mutation keys.
Use the compound-key contract. Preserve each app's declared key order.
Use CI for the app conversion and latency comparison. Source work does not authorize a change to a real user's data.
