/**
 * The code `everlit login` takes. The dashboard shows `<CODE>@<host>` so the spec's one-line
 * `everlit login <code>` needs nothing else, e.g. `K7PQ2M9X@everlit.tail1234.ts.net`.
 * HTTPS is implied; any other scheme (local development) is kept: `K7PQ2M9X@http://127.0.0.1:7420`.
 * A bare code still works with `--host`.
 */
export function formatLoginCode(code: string, publicUrl: string): string {
  const u = new URL(publicUrl);
  const host = u.protocol === 'https:' ? u.host : u.origin;
  return `${code}@${host}`;
}

export function parseLoginCode(input: string): { code: string; host?: string } {
  const s = input.trim();
  const at = s.indexOf('@');
  if (at < 0) return { code: s };
  const code = s.slice(0, at);
  const rest = s.slice(at + 1);
  if (!code || !rest) throw new Error(`"${input}" is not a pairing code`);
  const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rest) ? rest : `https://${rest}`).origin;
  return { code, host };
}
