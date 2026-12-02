# provetests

Your agent's new tests are green. Would they go red if its change were reverted?

At the end of every turn, provetests takes the code from before the turn, drops in only the tests the turn added or changed, and runs them there, in a throwaway git worktree (your working tree is never touched). A new test that passes on the old code can't catch the change, so the turn is sent back to Claude with the test's name:

```
provetests: 1 of 3 new tests fail on the code from before this turn, 2 pass there and can't catch this change · 1.4s
```

A test that can't even load on the old code (it imports something the turn added) is reported as unproven, not as failing.

## Install

```
/plugin marketplace add davekiss/mods
/plugin install provetests@davekiss
```

Needs git. Runs `node --test` by default, `vitest`/`jest` when they're in package.json, and pytest for `test_*.py`. Override with `PROVETESTS_CMD="npm test -- {file}"`.

## Check by hand

```
node bin/provetests.mjs --base HEAD          # new tests in the working tree vs the last commit
node bin/provetests.mjs --base main --json   # a branch's new tests vs main
```

Exit code 1 when a new test can't fail.
