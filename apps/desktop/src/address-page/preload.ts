// The address page's own bridge (server phase 6): the page state and «Collega», nothing else. The main process answers
// only this window's main frame on the address page itself (window.ts addressSenderTrusted).
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('msShell', {
  init: (): Promise<unknown> => ipcRenderer.invoke('ms-shell:init'),
  connect: (address: unknown): Promise<unknown> => ipcRenderer.invoke('ms-shell:connect', typeof address === 'string' ? address : ''),
});
