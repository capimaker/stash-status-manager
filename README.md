# Stash Status Manager

Manage your Git stashes and tag them with statuses and colors, so you can see at a glance which ones are pending, which are already in production and which you can discard.

It works with stashes created from VS Code, GitLens, the terminal or any other tool, because it reads them straight from Git. It needs no other extension or external service, and it sends no data anywhere.

The interface is in English, and in Spanish if VS Code is set to Spanish. [Resumen en español](#en-español)

## Where to find it

The extension adds no icon to the Activity Bar. It lives inside **Source Control**. Open a folder that contains a Git repository and follow these steps.

**1. Open Source Control.** Click the branch icon in the Activity Bar, or press `Ctrl+Shift+G` (on macOS it is also the **Control** key, not Command).

![Step 1: click the Source Control icon](images/screenshots/step1.png)

**2. Open the "Stashes (Status)" section** at the bottom of the panel.

![Step 2: expand Stashes (Status)](images/screenshots/step2.png)

**3. See your stashes,** colored by status. Click a file to compare it.

![Step 3: stashes with their status colors](images/screenshots/step3.png)

**Right-click a stash** to change its status or act on it.

![Context menu of a stash](images/screenshots/menu.png)

## Which repositories are listed

Every Git repository found inside the folders you have open, plus any other repository VS Code shows in Source Control, for example the one of a file you opened from another project.

If Git blocks a project because its folder belongs to another user, which is common after copying it from another computer or on an external drive, it is listed with a lock. Click it to see why and, if you know where the project comes from, trust that folder.

## Branches

A second section in Source Control, **Branches**, so you can look at branches and stashes at the same time.

- Each branch shows what is left to push or pull. Open it to see its latest commits and the files of each one.
- After a fetch, the color of a branch tells what it needs: **orange** has commits to pull, **green** has commits to push, **yellow** has both, and **red** lost its branch on the remote. The button next to it changes with the state: fetch, pull, push or publish.
- Branches such as `feature/login` and `feature/payments` are grouped in a `feature` folder.
- The filter button chooses what is listed: your local branches (the default), **All**, or the ones you mark.
- **Compare** a branch with the current one, or with any other, to see the commits only each one has and the files that changed. Comparing changes nothing in your repository.
- **Fetch From All Remotes** downloads what is new without touching your files.
- On a branch you can switch to it, start a new branch or a tag from it, pull it from the remote without switching to it (it only moves forward), rename it, or push or publish it. Right-click for everything: the actions are grouped into Sync, Merge, Rebase and Reset, Compare and More.
- **Merge** another branch into yours, or **rebase** yours onto it. Both ask first, need your changes committed or stashed, and if they stop on conflicts a row at the top lets you continue or cancel.
- **Delete** removes only your local branch. If it holds commits that are nowhere else you are asked twice, and you can undo from the notification.
- **Reset** (soft, mixed or hard) asks first and can be undone from the notification. A hard reset stashes your uncommitted changes before moving.
- On a commit: **undo** it if it is the last one (its changes stay staged), copy its hash, open it on GitHub, GitLab or Bitbucket, **revert** it, **cherry-pick** it, reset to it, or start a branch or tag there.
- Pull only moves forward, and push is never forced.
- **Compare** with the upstream or with your current files, and open the branch or a new pull request on GitHub, GitLab or Bitbucket.

## Statuses

| Color | Badge | Meaning |
| --- | --- | --- |
| Yellow | `PD` | Pending |
| Green | `PR` | In production, set by hand or detected |
| Blue | `TS` | Matches the testing branch |
| Purple | `BR` | In the branch you have checked out |
| Red | `XX` | Discarded |

Right-click a stash to change its status. It is only a label: marking a stash as discarded does not delete it. Exact shades depend on your theme.

## Actions

Buttons follow the usual GitLens layout, so they feel familiar.

- **In the view and in the Source Control header:** the stash icon creates a stash with all changes, tracked files only, staged changes only, or everything while keeping staged changes.
- **On each stash:** the tray applies it and asks whether to keep it or remove it from the list, the pencil renames it and the trash can deletes it. The context menu also lets you view all its changes, open it as a patch and copy its message or hash.
- **On each file in a stash:** click to compare before and after. From the context menu you can compare it with the current file, open it or restore just that file.
- **On your Git changes:** use the stash icon on "Changes", on "Staged Changes" or on a file. From "Staged Changes" only what is staged gets stashed.

If you delete a stash by mistake, use **Undo** in the notification or **Recover Deleted Stash…** in the view's `…` menu, as long as Git has not cleaned up its data.

## Automatic detection

The colors follow your branches, with nothing to configure:

| Color | When |
| --- | --- |
| Green `PR` | The changes are in production: the main branch of the remote (`origin/main`, or whatever it uses) |
| Blue `TS` | They are in the testing branch, if you set one |
| Purple `BR` | They are in the branch you have checked out. Hover to see whether they are pushed |

The colors update when you switch branches, commit, pull or push. Purple only replaces **Pending**: a status you set by hand is kept.

A stash is detected when the branch contains its changes, even if the same files have other edits. If later edits touch the same or adjacent lines, or for binary, renamed or new files that changed afterwards, the match can be missed. It is a hint, not proof that anything was deployed. Your local copy of remote branches is used, so run `git fetch` to see what others pushed.

To use other branches, search for `Stash Status` in Settings:

| Setting | What it is for | Default |
| --- | --- | --- |
| `stashStatus.productionRef` | Production branch | Detected |
| `stashStatus.testRef` | Testing branch, for example `origin/test` | None |
| `stashStatus.scanDepth` | Depth when looking for repositories | `5` |
| `stashStatus.refreshSeconds` | Seconds between refreshes | `30` |

## Requirements

- VS Code 1.85 or later.
- Git 2.26 or later. The extension uses the same Git as VS Code, including the one set in `git.path`.
- A trusted workspace.

## Good to know

- Statuses are saved in your workspace and are not shared with other people or machines.
- If applying a stash causes conflicts, it stays in the list.
- Renaming a stash moves it to the top of the list, because Git cannot change it in place. Its status is kept.
- If a file has staged and unstaged changes on the same lines, the staged part cannot be stashed on its own. You get a warning and nothing is modified.
- When you stash individual files from "Changes", staged deletions and renames are saved as unstaged changes.
- Repositories inside `node_modules`, `vendor`, `build`, `dist`, `out` or virtual environments are not searched.

## En español

Gestiona tus stashes de Git con colores, para saber de un vistazo en qué estado está cada uno: **pendiente**, **en la rama actual**, **en pruebas**, **en producción** o **descartado**. Puedes crear, buscar, aplicar, renombrar, borrar y recuperar stashes, ver y comparar sus archivos o traer solo uno.

Los colores se detectan solos según tus ramas. La sección **Ramas** muestra las ramas con sus commits y permite comparar ramas, cambiar de rama, crear una, hacer pull y hacer fetch de todos los remotos.

No añade ningún icono a la barra lateral: está dentro de **Control de código fuente**, en las secciones **Ramas** y **Stashes (Estado)**. La extensión aparece en español si tienes VS Code en español.

## License

MIT. This is an independent project.
