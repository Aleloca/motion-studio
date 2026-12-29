/**
 * The service API's error log: the clients send content (prompts, clinical data), and an error's message or cause may repeat
 * it (a provider's refusal quotes the request). So only the error's class, its short `code` and the stack's frames are written.
 */
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function svcLogError(log: (line: string) => void): (err: unknown) => void {
  return (err) => {
    const name = err instanceof Error ? err.name : typeof err;
    const code = (err as { code?: unknown } | null)?.code;
    log(`svc error: ${safeNameOf(err)}${codeOf(err)} \n${framesOf(err)}`);
  };
}

function safeNameOf(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return CODE.test(name) ? name : 'Error';
}

function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CODE.test(code) ? ` ${code}` : '';
}

/**
 * The frames after the stack's header. The message is cut off by position (it may span lines that look like frames); if it
 * cannot be located in the stack (a custom stack), no frame is written at all.
 */
function framesOf(err: unknown): string {
  if (!(err instanceof Error) || typeof err.stack !== 'string') return '';
  const { stack, message } = err;
  let rest: string;
  if (message === '') {
    const nl = stack.indexOf('\n');
    rest = nl < 0 ? '' : stack.slice(nl);
  } else {
    const at = stack.indexOf(message);
    if (at < 0) return '';
    rest = stack.slice(at + message.length);
  }
  return rest.split('\n').filter((l) => /^\s+at /.test(l)).join('\n');
}
