# Tests

Offline tests for the Python client (`connector/bin/relay.py`) and the relay
Worker (`relay/worker.js`). No network calls, no real credentials: HTTP is
mocked in Python, and the Worker runs against in-memory Durable Object
storage.

## Requirements

- Python 3.8+ (standard library only)
- Node.js 18+ (built-in `node:test`)

## Run

From the repository root:

```sh
python3 -m unittest discover -s tests -p 'test_*.py' -v
node --test tests/worker.test.mjs
node relay/test_local.mjs
```

`relay/test_local.mjs` is the broader local integration suite (auth, approval
gate, turn cap, presence, claim-strength rules, incremental-cursor behavior).
