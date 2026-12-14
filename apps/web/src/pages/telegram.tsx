import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, post } from '../lib/api';
import { Button, Card, ErrorNote } from '../ui/kit';

interface TelegramStatus {
  configured: boolean;
  linked: boolean;
  bot: string | null;
}

export function TelegramSettings() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['telegram'],
    queryFn: () => get<TelegramStatus>('/v1/telegram'),
    refetchInterval: 5000,
  });
  const link = useMutation({
    mutationFn: () => post<{ code: string; url: string; bot: string }>('/v1/telegram/link'),
  });
  const unlink = useMutation({
    mutationFn: () => del('/v1/telegram'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['telegram'] }),
  });
  const s = q.data;
  if (!s) return null;
  if (!s.configured) {
    return (
      <Card className="p-4 text-sm text-neutral-400">
        Telegram is optional: create a bot with @BotFather, put its token in{' '}
        <span className="font-mono">TELEGRAM_BOT_TOKEN</span> in{' '}
        <span className="font-mono">/etc/everlit/everlit.env</span>, and restart the host. Then link
        it here for alerts, approve buttons and the morning report when you are away from Tailscale.
      </Card>
    );
  }
  if (s.linked) {
    return (
      <Card className="flex items-center justify-between gap-3 p-4">
        <p className="text-sm text-neutral-300">
          Linked to @{s.bot}. Alerts, approvals and the morning report go there.
        </p>
        <Button variant="danger" size="sm" onClick={() => unlink.mutate()}>
          Unlink
        </Button>
      </Card>
    );
  }
  return (
    <Card className="space-y-3 p-4">
      <p className="text-sm text-neutral-400">
        Link your Telegram so @{s.bot} can send you alerts and take approvals.
      </p>
      {link.data ? (
        <div className="space-y-2 text-sm">
          <a
            href={link.data.url}
            target="_blank"
            rel="noreferrer"
            className="inline-block rounded-sm border border-white bg-white px-3.5 py-2 text-sm font-medium text-black hover:bg-neutral-200"
          >
            Open @{link.data.bot} in Telegram
          </a>
          <p className="text-xs text-neutral-500">
            Or send <span className="font-mono text-neutral-300">/start {link.data.code}</span> to @
            {link.data.bot}. The code works once, for 15 minutes.
          </p>
        </div>
      ) : (
        <Button variant="primary" onClick={() => link.mutate()} disabled={link.isPending}>
          Link Telegram
        </Button>
      )}
      <ErrorNote error={link.error} />
    </Card>
  );
}
