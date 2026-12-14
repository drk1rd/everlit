import { z } from 'zod';

/** The GitHub App each Everlit install registers for itself (no shared app, no middleman). */
export function buildManifest(opts: { hostName: string; publicUrl: string }) {
  const base = opts.publicUrl.replace(/\/+$/, '');
  return {
    name: `Everlit (${opts.hostName})`.slice(0, 34),
    url: base,
    redirect_url: `${base}/github/manifest-callback`,
    setup_url: `${base}/github/installed`,
    setup_on_update: true,
    public: false,
    // The host is private, so GitHub cannot reach it: no webhook; the host polls instead.
    hook_attributes: { url: `${base}/github/webhook`, active: false },
    default_permissions: {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      checks: 'read',
      metadata: 'read',
    },
    default_events: [],
  };
}

/** Where the browser posts the manifest form: a personal account or an organization. */
export function manifestFormAction(webBase: string, state: string, org?: string): string {
  const b = webBase.replace(/\/+$/, '');
  const path = org
    ? `/organizations/${encodeURIComponent(org)}/settings/apps/new`
    : '/settings/apps/new';
  return `${b}${path}?state=${encodeURIComponent(state)}`;
}

export const manifestConversionSchema = z.looseObject({
  id: z.number().int(),
  slug: z.string(),
  html_url: z.string().optional(),
  owner: z.looseObject({ login: z.string() }).nullish(),
  pem: z.string(),
  client_id: z.string().optional(),
  client_secret: z.string().optional(),
  webhook_secret: z.string().nullish(),
});
export type ManifestConversion = z.infer<typeof manifestConversionSchema>;

/** Exchange the temporary code GitHub hands back for the new app's credentials. */
export async function convertManifestCode(
  apiBase: string,
  code: string,
): Promise<ManifestConversion> {
  const res = await fetch(
    `${apiBase.replace(/\/+$/, '')}/app-manifests/${encodeURIComponent(code)}/conversions`,
    {
      method: 'POST',
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    },
  );
  const body = (await res.json().catch(() => ({}))) as unknown;
  if (!res.ok) {
    const msg = (body as { message?: string }).message ?? `HTTP ${res.status}`;
    throw new Error(`GitHub did not accept the app code (${msg}); start Connect GitHub again`);
  }
  return manifestConversionSchema.parse(body);
}
