# Starting a task

Before starting each new task, fetch the latest main branch with `git fetch origin main`.
Create the task branch from the freshly fetched commit with `git switch --no-track -c <task-branch> origin/main`. Use a separate worktree if needed to preserve unfinished local changes.
