import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ReportBody } from './manage';
import { get, type ApprovalView, type Device, type Report, type SessionView } from '../lib/api';
import { ago, Card, Empty, money, needsOwner, PageTitle, Section, SessionRow } from '../ui/kit';

export function HomePage() {
  const sessions = useQuery({
    queryKey: ['sessions', 'all'],
    queryFn: () => get<{ sessions: SessionView[] }>('/v1/sessions?limit=200'),
  });
  const approvals = useQuery({
    queryKey: ['approvals'],
    queryFn: () => get<{ approvals: ApprovalView[] }>('/v1/approvals'),
  });
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: () => get<{ devices: Device[] }>('/v1/devices'),
  });
  const report = useQuery({
    queryKey: ['reports', 'latest'],
    queryFn: () => get<{ report: Report | null }>('/v1/reports/latest'),
  });

  const all = sessions.data?.sessions ?? [];
  const needs = all.filter(needsOwner);
  // Running and not blocked on the owner (those are under Needs you).
  const running = all.filter(
    (s) => (s.state === 'running' && !s.wait_reason) || s.state === 'starting',
  );
  const queued = all.filter((s) => s.state === 'queued');
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const spentToday = all
    .filter((s) => s.started_at && new Date(s.started_at) >= today)
    .reduce((n, s) => n + s.cost_usd, 0);
  const laptops = (devices.data?.devices ?? []).filter((d) => d.kind === 'laptop');
  // The host knows which laptops have the hands daemon connected right now.
  const online = laptops.filter((d) => d.online);

  return (
    <div className="space-y-6">
      <PageTitle
        action={
          <Link
            to="/sessions/new"
            className="rounded-sm border border-white bg-white px-3.5 py-2 text-sm font-medium text-black hover:bg-neutral-200"
          >
            New session
          </Link>
        }
      >
        Overview
      </PageTitle>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Running" value={String(running.length)} />
        <Stat
          label="Needs you"
          value={String(
            needs.length +
              // Approvals of sessions not already counted above.
              (approvals.data?.approvals ?? []).filter(
                (a) => !needs.some((s) => s.id === a.session_id),
              ).length,
          )}
          tone={needs.length ? 'text-white' : undefined}
        />
        <Stat label="Queued" value={String(queued.length)} />
        <Stat label="Spent today" value={money(spentToday)} />
      </div>

      <p className="text-sm text-neutral-400">
        {laptops.length === 0 ? (
          <>
            No laptop paired yet.{' '}
            <Link
              to="/devices"
              className="text-white underline underline-offset-2 hover:text-neutral-300"
            >
              Pair one
            </Link>{' '}
            to use laptop tools.
          </>
        ) : online.length ? (
          <>Laptop online: {online.map((d) => d.name).join(', ')}</>
        ) : (
          <>Laptop offline (last seen {ago(laptops[0]!.last_seen_at)})</>
        )}
      </p>

      <Section title="Needs you">
        {needs.length ? (
          <Card>
            {needs.map((s) => (
              <SessionRow key={s.id} s={s} />
            ))}
          </Card>
        ) : (
          <Empty>Nothing needs you right now.</Empty>
        )}
      </Section>

      <Section title="Running">
        {running.length ? (
          <Card>
            {running.map((s) => (
              <SessionRow key={s.id} s={s} />
            ))}
          </Card>
        ) : (
          <Empty>No sessions running.</Empty>
        )}
      </Section>

      {report.data?.report && (
        <Section
          title="Morning report"
          action={
            <Link to="/reports" className="text-xs text-neutral-400 hover:text-neutral-200">
              All reports
            </Link>
          }
        >
          <Card className="p-4">
            <ReportBody md={report.data.report.body_md} />
          </Card>
        </Section>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: string | undefined }) {
  return (
    <Card className="px-4 py-3.5">
      <div className="font-mono text-[11px] tracking-[0.14em] text-neutral-500 uppercase">
        {label}
      </div>
      <div className={`mt-1.5 font-mono text-2xl tabular-nums ${tone ?? 'text-neutral-300'}`}>
        {value}
      </div>
    </Card>
  );
}
