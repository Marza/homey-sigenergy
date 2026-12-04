# Starting a task

Before starting each new task, fetch the latest main branch with `git fetch origin main`.
Create the task branch from the freshly fetched commit with `git switch --no-track -c <task-branch> origin/main`. Use a separate worktree if needed to preserve unfinished local changes.

# After a pull request is merged

When a PR is confirmed merged into `main`, fetch `origin/main` and delete its local task branch if it still exists. Check `git worktree list` first. If the branch is checked out in the current worktree and it is clean, switch to `main` and fast-forward with `git merge --ff-only origin/main`. Leave a branch in place if its worktree has local changes or it is in use by another worktree.

Verify that the local branch tip is an ancestor of `origin/main` before using `git branch -d -- <task-branch>`. For a squash or rebase merge, verify that the local tip exactly matches the merged PR's head SHA and that its merge commit is in `origin/main`; then use `git branch -D -- <task-branch>` if needed. Keep the branch if it contains additional unmerged commits or the merge cannot be verified.
