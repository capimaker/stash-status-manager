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

## Statuses

| Color | Badge | Meaning |
| --- | --- | --- |
| Yellow | `PD` | Pending |
| Green | `PR` | In production, set by hand or detected |
| Blue | `TS` | Matches the testing branch |
| Red | `XX` | Discarded |

Right-click a stash to change its status. It is only a label: marking a stash as discarded does not delete it. Exact shades depend on your theme.

## Actions

Buttons follow the usual GitLens layout, so they feel familiar.

- **In the view and in the Source Control header:** the stash icon creates a stash with all changes, tracked files only, staged changes only, or everything while keeping staged changes.
- **On each stash:** the tray applies it and asks whether to keep it or remove it from the list, the pencil renames it and the trash can deletes it. The context menu also lets you view all its changes, open it as a patch and copy its message or hash.
- **On each file in a stash:** click to compare before and after. From the context menu you can compare it with the current file, open it or restore just that file.
- **On your Git changes:** use the stash icon on "Changes", on "Staged Changes" or on a file. From "Staged Changes" only what is staged gets stashed.

If you delete a stash by mistake, use **Undo** in the notification or **Recover Deleted Stash…** in the view's `…` menu, as long as Git has not cleaned up its data.

## Production and testing detection (optional)

In Settings, search for `Stash Status` and enter the branches to compare against:

| Setting | What it is for | Example |
| --- | --- | --- |
| `stashStatus.productionRef` | Production branch | `origin/main` |
| `stashStatus.testRef` | Testing branch | `origin/test` |
| `stashStatus.scanDepth` | Depth when looking for repositories | `5` |
| `stashStatus.refreshSeconds` | Seconds between refreshes | `30` |

A stash matches when all of its files are identical to the ones on that branch. This is a hint, not proof that it was deployed: if a file changed afterwards, the match may be missed. Your local copy of the branch is used, so run `git fetch` to keep it up to date.

An automatic match is shown instead of your manual status, which is kept and visible on hover.

## Requirements

- VS Code 1.85 or later.
- Git 2.26 or later, available on your PATH.
- A trusted workspace.

## Good to know

- Statuses are saved in your workspace and are not shared with other people or machines.
- If applying a stash causes conflicts, it stays in the list.
- Renaming a stash moves it to the top of the list, because Git cannot change it in place. Its status is kept.
- If a file has staged and unstaged changes on the same lines, the staged part cannot be stashed on its own. You get a warning and nothing is modified.
- When you stash individual files from "Changes", staged deletions and renames are saved as unstaged changes.
- Repositories inside `node_modules`, `vendor`, `build`, `dist`, `out` or virtual environments are not searched.

## En español

Gestiona tus stashes de Git y márcalos como **pendiente**, **en producción** o **descartado**, con colores, para saber de un vistazo en qué estado está cada uno. Puedes crear, aplicar, renombrar, borrar y recuperar stashes, ver y comparar sus archivos o traer solo uno.

No añade ningún icono a la barra lateral: está dentro de **Control de código fuente**, en la sección **Stashes (Estado)**. La extensión aparece en español si tienes VS Code en español.

## License

MIT. This is an independent project, not affiliated with GitLens or GitKraken.
