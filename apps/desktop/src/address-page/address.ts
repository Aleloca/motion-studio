// The address page's script (server phase 6): no framework. Its texts, the saved address and a start message come from the
// main process (ms-shell:init); «Collega» and «Riprova» send the typed address (ms-shell:connect), and on success the
// main process opens the server in its own window.

/** What ms-shell:init answers (main.ts). */
export interface AddressPageState {
  locale: string;
  strings: { label: string; placeholder: string; connect: string; connecting: string; retry: string };
  address?: string;
  message?: string;
  retry?: boolean;
  /** The shell is asking the saved server (at start): the page waits, «Collegamento…» on the button. */
  connecting?: boolean;
}
type ConnectAnswer = { ok: true } | { ok: false; message: string };
interface ShellBridge { init(): Promise<AddressPageState>; connect(address: string): Promise<ConnectAnswer> }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function start(): Promise<void> {
  const bridge = (window as unknown as { msShell?: ShellBridge }).msShell;
  if (!bridge) return;
  const state = await bridge.init();
  const s = state.strings;
  const form = $<HTMLFormElement>('form');
  const input = $<HTMLInputElement>('address');
  const message = $<HTMLParagraphElement>('message');
  const connect = $<HTMLButtonElement>('connect');
  const retry = $<HTMLButtonElement>('retry');
  document.documentElement.lang = state.locale;
  $<HTMLLabelElement>('label').textContent = s.label;
  input.placeholder = s.placeholder;
  connect.textContent = s.connect;
  retry.textContent = s.retry;
  retry.hidden = !state.retry;
  if (state.address) input.value = state.address;
  const say = (text: string | undefined) => { message.textContent = text ?? ''; message.hidden = !text; };
  say(state.message);
  let busy = false;
  const go = async () => {
    if (busy) return;
    busy = true;
    connect.disabled = true; retry.disabled = true; input.disabled = true;
    connect.textContent = s.connecting;
    say(undefined);
    try {
      const r = await bridge.connect(input.value);
      if (r.ok) return; // the main process opens the server and closes this window
      say(r.message);
    } catch {
      say(undefined);
    }
    busy = false;
    connect.disabled = false; retry.disabled = false; input.disabled = false;
    connect.textContent = s.connect;
    input.focus();
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); void go(); });
  retry.addEventListener('click', () => { void go(); });
  if (state.connecting) {
    busy = true;
    connect.disabled = true; retry.disabled = true; input.disabled = true;
    connect.textContent = s.connecting;
    return; // the main process opens the server, or reopens this page with what went wrong
  }
  input.focus();
  input.select();
}

void start();
