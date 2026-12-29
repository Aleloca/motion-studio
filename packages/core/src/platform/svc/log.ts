/**
 * The service API's error log: the clients send content (prompts, clinical data), and an error's message or cause may repeat
 * it (a provider's refusal quotes the request). So only the error's class, its short `code` and the stack's frames are written.
 */
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function svcLogError(log: (line: string) => void): (err: unknown) => void {
  return (err) => {
    const name = err instanceof Error ? err.name : typeof err;
    const code = (err as { code?: unknown } | null)?.code;
    const stack = err instanceof Error && typeof err.stack === 'string' ? err.stack : '';
    // The first lines (up to the first frame) are the message, which may span several lines: keep only the frames.
    const frames = stack.split('\n').filter((l) => /^\s+at /.test(l)).join('\n');
    const safeName = CODE.test(name) ? name : 'Error';
    log(`svc error: ${safeName}${typeof code === 'string' && CODE.test(code) ? ` ${code}` : ''} \n${frames}`);
  };
}
