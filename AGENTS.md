<!-- hushrun:start (hushrun init writes this block; run it again to update it) -->
## Before you push: hushrun

This repository's checks run through hushrun, which skips a check when this exact code already
passed it: on this machine, and in CI once the repository shares its results. Commit, then run
`hushrun ready` (`npx hushrun ready` where hushrun is a dev dependency). Run the commands it
prints, fix what fails, and push once it says the code is ready.

The pre-push hook refuses a coding agent's push until then, and `hushrun ready` installs it in a
clone that has none. Don't use `--no-verify` unless a person asks you to. If a check can't run on
this machine, tell the person what it needs. When you report back, say which checks hushrun skipped
and which `hushrun ready` said CI still runs. More:
https://hushrun.com/docs/for-agents.md
<!-- hushrun:end -->

## The REST contract

`docs/rest.md` is the REST API's contract, and `test/rest-contract.test.ts` holds the server to it. A change to a
part it marks **stable** needs the agreement of the owner of the code hub that calls it (Jccorzo/cgs), because a
client in another repository depends on it: renaming, removing or retyping a key, or changing a status or a
header. Adding a key to a response doesn't break that client (it ignores keys it doesn't know), but the test pins
each body's exact keys, so update `docs/rest.md` and the test with it.
