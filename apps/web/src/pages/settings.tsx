import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { get, patch, post, type Agent, type Settings } from '../lib/api';
import { currentSubscription, disablePush, enablePush, pushSupported } from '../lib/push';
import { Button, Card, ErrorNote, Field, Input, PageTitle, Section, cx } from '../ui/kit';
import { GithubSettings } from './github';
import { TelegramSettings } from './telegram';

export function SettingsPage() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const q = useQuery({
    queryKey: ['settings'],
    queryFn: () =>
      get<{ settings: Settings; public_url: string; anthropic_key: boolean | null }>(
        '/v1/settings',
      ),
  });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => get<{ agents: Agent[] }>('/v1/agents'),
  });
  const [s, setS] = useState<Settings | null>(null);
  const [pushOn, setPushOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (q.data && !s) setS(q.data.settings);
  }, [q.data, s]);
  useEffect(() => {
    void currentSubscription().then((sub) => setPushOn(!!sub));
  }, []);

  const save = useMutation({
    mutationFn: () => patch<{ settings: Settings }>('/v1/settings', s),
    onSuccess: (r) => {
      setS(r.settings);
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });
  const push = useMutation({
    mutationFn: async (on: boolean) => {
      if (on) await enablePush();
      else await disablePush();
      return on;
    },
    onSuccess: setPushOn,
  });
  const testPush = useMutation({ mutationFn: () => post<{ sent: number }>('/v1/push/test') });
  const addPasskey = useMutation({
    mutationFn: async () => {
      const { startRegistration } = await import('@simplewebauthn/browser');
      const { state, options } = await post<{ state: string; options: never }>(
        '/v1/auth/passkeys/options',
      );
      const response = await startRegistration({ optionsJSON: options });
      await post('/v1/auth/passkeys/verify', { state, response });
    },
  });
  const logout = useMutation({
    mutationFn: () => post('/v1/auth/logout'),
    onSuccess: () => nav({ to: '/signin' }),
  });

  if (!s) return <ErrorNote error={q.error} />;
  const num = (v: string) => (v === '' ? 0 : Number(v));
  const set = <K extends keyof Settings>(k: K, v: Partial<Settings[K]>) =>
    setS({ ...s, [k]: { ...s[k], ...v } });

  return (
    <div className="space-y-6">
      <PageTitle>Settings</PageTitle>

      <Section title="Notifications">
        <Card className="space-y-3 p-4">
          <p className="text-sm text-neutral-400">
            Get a notification when a session needs an approval, asks a question, waits on your
            laptop, finishes or fails, and when the morning report is ready.
          </p>
          {!pushSupported() && (
            <p className="text-sm text-neutral-200">
              This browser cannot receive notifications here. On iPhone, add Everlit to the home
              screen first.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant={pushOn ? 'secondary' : 'primary'}
              onClick={() => push.mutate(!pushOn)}
              disabled={!pushSupported() || push.isPending}
            >
              {pushOn ? 'Turn off on this device' : 'Turn on for this device'}
            </Button>
            {pushOn && (
              <Button variant="ghost" onClick={() => testPush.mutate()}>
                Send a test
              </Button>
            )}
          </div>
          <ErrorNote error={push.error ?? testPush.error} />
        </Card>
      </Section>

      <form
        className="space-y-6"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Section title="Limits">
          <Card className="grid gap-4 p-4 sm:grid-cols-2">
            <Field label="Sessions at once">
              <Input
                type="number"
                min={1}
                max={32}
                value={s.runner.max_parallel_sessions}
                onChange={(e) => set('runner', { max_parallel_sessions: num(e.target.value) })}
              />
            </Field>
            <Field
              label="Daily spend cap (USD)"
              hint="0 means no cap. New sessions stop starting once reached."
            >
              <Input
                type="number"
                min={0}
                step="1"
                value={s.runner.daily_spend_cap_usd}
                onChange={(e) => set('runner', { daily_spend_cap_usd: num(e.target.value) })}
              />
            </Field>
            <Field label="Default budget per session (USD)">
              <Input
                type="number"
                min={0.1}
                step="0.5"
                value={s.runner.default_budget_usd}
                onChange={(e) => set('runner', { default_budget_usd: num(e.target.value) })}
              />
            </Field>
            <Field label="Default max turns">
              <Input
                type="number"
                min={1}
                value={s.runner.default_max_turns}
                onChange={(e) => set('runner', { default_max_turns: num(e.target.value) })}
              />
            </Field>
            <Field
              label="Approval timeout (minutes)"
              hint="After this, a waiting session gives up its slot."
            >
              <Input
                type="number"
                min={1}
                value={s.runner.approval_timeout_minutes}
                onChange={(e) => set('runner', { approval_timeout_minutes: num(e.target.value) })}
              />
            </Field>
          </Card>
        </Section>

        <Section title="Schedule">
          <Card className="grid gap-4 p-4 sm:grid-cols-3">
            <Field label="Tonight starts at">
              <Input
                type="time"
                value={s.queue.tonight_starts_at}
                onChange={(e) => set('queue', { tonight_starts_at: e.target.value })}
              />
            </Field>
            <Field label="Morning report at">
              <Input
                type="time"
                value={s.report.send_at}
                onChange={(e) => set('report', { send_at: e.target.value })}
              />
            </Field>
            <Field label="Time zone">
              <Input
                value={s.report.timezone}
                onChange={(e) => set('report', { timezone: e.target.value })}
                placeholder="Europe/London"
              />
            </Field>
          </Card>
        </Section>
        <ErrorNote error={save.error} />
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {save.isSuccess ? 'Saved' : 'Save settings'}
        </Button>
      </form>

      <Section title="Agents">
        {q.data && q.data.anthropic_key !== null && (
          <p
            className={cx(
              'text-sm',
              q.data.anthropic_key ? 'text-neutral-400' : 'font-medium text-white',
            )}
          >
            {q.data.anthropic_key
              ? 'Anthropic API key: set'
              : 'Anthropic API key: not set. Add ANTHROPIC_API_KEY to /etc/everlit/everlit.env, then sudo systemctl restart everlit.'}
          </p>
        )}
        <Card>
          {agents.data?.agents.map((a) => (
            <div key={a.id} className="border-b border-neutral-800 px-3 py-3 last:border-0">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-neutral-100">
                  {a.displayName} <span className="font-mono text-xs text-neutral-500">{a.id}</span>
                  {a.default && (
                    <span className="ml-2 rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] text-neutral-300 uppercase">
                      default
                    </span>
                  )}
                </span>
                <span
                  className={cx(
                    'text-xs',
                    a.status?.ok
                      ? 'font-mono text-neutral-400 uppercase'
                      : 'font-mono font-semibold text-white uppercase',
                  )}
                >
                  {a.status ? (a.status.ok ? 'ready' : 'not ready') : ''}
                </span>
              </div>
              {a.status?.message && (
                <p className="mt-1 text-xs text-neutral-500">{a.status.message}</p>
              )}
            </div>
          ))}
        </Card>
        <p className="text-xs text-neutral-500">
          Add agents (any ACP agent, or a plugin) under agents: in /etc/everlit/config.yaml.
        </p>
      </Section>

      <Section title="Telegram">
        <TelegramSettings />
      </Section>

      <Section title="GitHub">
        <GithubSettings />
      </Section>

      <Section title="Sign-in">
        <Card className="space-y-3 p-4">
          <p className="text-sm text-neutral-400">
            Add a passkey to sign in with your fingerprint, face or device PIN instead of a password
            and code.
          </p>
          <Button
            onClick={() => addPasskey.mutate()}
            disabled={addPasskey.isPending || typeof window.PublicKeyCredential === 'undefined'}
          >
            {addPasskey.isSuccess ? 'Passkey added' : 'Add a passkey'}
          </Button>
          <ErrorNote error={addPasskey.error} />
        </Card>
      </Section>

      <Button variant="ghost" onClick={() => logout.mutate()}>
        Sign out of this browser
      </Button>
    </div>
  );
}
