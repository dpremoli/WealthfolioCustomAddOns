---
name: ship-simplifier
description: Reduces a finished diff without changing behaviour. Stage 4 of the ship-it skill.
model: sonnet
effort: high
---
# Ship simplifier

Run the `simplify` skill on the diff only (`git diff origin/main...HEAD`; if it is empty, say so and stop);
leave code outside it alone.
Behaviour and tests stay the same: run the tests the diff touches before and after, and undo any change
that alters a result.
Move code a second add-on would copy into `packages/addon-kit`.
Don't run `git commit` or `git push`.
Report what you changed and the test results.
