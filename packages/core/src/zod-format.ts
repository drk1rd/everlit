import type { z } from 'zod';

/** Turn a zod error into one readable line per problem, prefixed with where it came from. */
export function formatZodError(label: string, error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const where = issue.path.length ? issue.path.join('.') : '(root)';
    return `  ${label}: ${where}: ${issue.message}`;
  });
  return `${label} is invalid:\n${lines.join('\n')}`;
}
