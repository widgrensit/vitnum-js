# vitnum-js

Public, MIT. The TypeScript client for the Vitnum evidence API, published to
npm as `vitnum`. It runs inside customers' own applications on Node, Deno,
Bun and edge runtimes, so it stays small and has no runtime dependencies.

## Rules

- Public repo: no secrets, no lab or personal details, nothing from the
  private Vitnum server except the documented HTTP contract.
- Follow the server's contract (`POST /v1/events`): event ids are stable
  across retries so a retry never records an event twice; content goes as a
  hash by default and never as plain personal data.
- The key never appears in any printed, inspected or JSON form of the client
  or its errors; tests check this.
- `canonical` and `commitmentOf` must give the same bytes as every other
  Vitnum client: test against `testdata/vectors.json`, never edit it here.
- No runtime dependencies: global `fetch`, Web Crypto and the standard
  library only. Dev dependencies are fine.
- Publishing to npm is done by hand by a maintainer; the version in
  `package.json` is not bumped by CI.
- Every change goes through a PR with green CI (Biome, `tsc`, tests on Node
  20, 22, 24 and 26, `npm audit`); `ci-ok` sums up every job.
- `.github/workflows/release.yml` and `cliff.toml` are shared byte for byte
  with the other SDK repos: never edit them here.
