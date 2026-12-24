# Changelog

## 0.4.2

- Fixed "spawn Unknown system error -86" on Macs with Apple silicon that have an old Intel Git first on the PATH. The extension now uses the same Git as VS Code, and looks for another one if it does not run.
- A project that Git blocks because the folder belongs to another user, for example after copying it from another computer, is now listed with an explanation and can be trusted from there.
- Branches, commits and pull requests also open on Bitbucket.

## 0.4.1

- Shorter right-click menu on branches, grouped into Sync, Merge, Rebase and Reset, Compare and More.
- One button per branch that follows its state: fetch, pull, push or publish.
- Buttons on commits: undo the last one, copy its hash and open it on GitHub or GitLab.
- Branches such as feature/login and feature/payments are grouped in folders.
- Merge and rebase say in which direction they go.
- Branches are colored by state after a fetch: orange needs a pull, green has commits to push, yellow has both, red lost its remote branch.
- Pull a branch that is behind without switching to it.

## 0.4.0

- Reset (soft, mixed or hard) with undo, revert, cherry-pick, rebase onto the upstream and change the upstream.
- Branch actions: merge, rebase, delete, rename, push or publish, tags, compare with the upstream or with your files, and open the branch or a pull request on the web.
- Compare two branches: the commits only each one has, and the files that changed.
- New **Branches** section: local and remote branches with their commits and files, switch, new branch, pull and fetch from all remotes.
- "Apply and remove (pop)" now asks for confirmation, and the stash can be brought back with "Recover Deleted Stash…".
- Search button: find a stash by part of its name, branch or file names.
- The production branch is detected automatically from the remote.
- New purple status for stashes whose changes are in the current branch, saying whether they are pushed.
- A stash is now detected when its changes are included, even if the files have other edits.
- Colors update on branch switches, commits, pulls and pushes.
- Repositories that VS Code shows in Source Control are now listed too, even outside the open folders, for example when you open a file from another project.
- The list updates when VS Code opens or closes a repository.

## 0.3.2

- Step-by-step screenshots showing where to find the extension.
- Link to the source code and issue tracker.

## 0.3.1

- English interface. Spanish is still used when VS Code is set to Spanish.
- Documentation in English.

## 0.3.0

- Create stashes from all changes, selected files or staged changes only.
- Apply, pop, rename, delete and recover deleted stashes.
- View the files in each stash, compare them and restore a single one.
- Automatic refresh when another tool changes your stashes.

## 0.2.0

- Manual statuses with colors, and optional production and testing detection.
