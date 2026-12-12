import type { MenuItemConstructorOptions } from 'electron';
import type { Messages } from './i18n.ts';
import type { ZoomKind } from './zoom.ts';

/**
 * The application menu as data (pure: no Electron runtime), in the language of `m`. `restart` enables the update entry.
 * `zoom` (decision 1055): the View menu's zoom items call it instead of the window roles (the page decides what zooms).
 * `changeServer` (server phase 6): «Cambia server…», in the app menu on macOS and in Help elsewhere; none without it.
 */
export function menuTemplate(m: Messages, opts: { mac: boolean; restart?: () => void; openRepo: () => void; zoom?: (kind: ZoomKind) => void; changeServer?: () => void }): MenuItemConstructorOptions[] {
  const d = m.desktop.menu;
  const z = opts.zoom;
  const zoomItems: MenuItemConstructorOptions[] = z ? [
    { label: d.resetZoom, accelerator: 'CommandOrControl+0', click: () => z('reset') },
    { label: d.zoomIn, accelerator: 'CommandOrControl+Plus', click: () => z('in') },
    // ⌘= without Shift, as the role accepted it.
    { label: d.zoomIn, accelerator: 'CommandOrControl+=', visible: false, acceleratorWorksWhenHidden: true, click: () => z('in') },
    { label: d.zoomOut, accelerator: 'CommandOrControl+-', click: () => z('out') },
  ] : [{ role: 'resetZoom', label: d.resetZoom }, { role: 'zoomIn', label: d.zoomIn }, { role: 'zoomOut', label: d.zoomOut }];
  const change = opts.changeServer;
  const changeItem: MenuItemConstructorOptions[] = change ? [{ label: d.changeServer, click: () => change() }] : [];
  // macOS: Electron's own app menu, with «Cambia server…» after About (role labels stay the system's, as with the appMenu role).
  const appMenu: MenuItemConstructorOptions = {
    label: 'Motion Studio',
    submenu: [
      { role: 'about' }, { type: 'separator' }, ...(change ? [...changeItem, { type: 'separator' as const }] : []),
      { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ],
  };
  return [
    ...(opts.mac ? [appMenu] : []),
    { label: d.edit, submenu: [{ role: 'undo', label: d.undo }, { role: 'redo', label: d.redo }, { type: 'separator' }, { role: 'cut', label: d.cut }, { role: 'copy', label: d.copy }, { role: 'paste', label: d.paste }, { role: 'selectAll', label: d.selectAll }] },
    { label: d.view, submenu: [{ role: 'reload', label: d.reload }, { role: 'togglefullscreen', label: d.fullScreen }, { type: 'separator' }, ...zoomItems] },
    { label: d.window, submenu: [{ role: 'minimize', label: d.minimize }, { role: 'close', label: d.close }] },
    { label: d.help, submenu: [
      { label: d.restartToUpdate, enabled: !!opts.restart, click: () => opts.restart?.() },
      ...(opts.mac || !change ? [] : [{ type: 'separator' as const }, ...changeItem]),
      { type: 'separator' }, { label: d.github, click: opts.openRepo },
    ] },
  ];
}
