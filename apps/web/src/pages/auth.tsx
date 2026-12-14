import { useMutation, useQueryClient } from '@tanstack/react-query';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useNavigate } from '@tanstack/react-router';
import QRCode from 'qrcode';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { post } from '../lib/api';
import { Button, ErrorNote, Field, Input } from '../ui/kit';

function Frame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-neutral-950 px-4 py-10">
      <div className="w-full max-w-sm space-y-6">
        <div className="flex items-center gap-2">
          <span className="size-3 rounded-full bg-amber-400 shadow-[0_0_14px] shadow-amber-400/70" />
          <span className="text-xl font-semibold text-neutral-50">Everlit</span>
        </div>
        <h1 className="text-lg font-semibold text-neutral-100">{title}</h1>
        {children}
      </div>
    </div>
  );
}

const passkeysSupported = () => typeof window !== 'undefined' && !!window.PublicKeyCredential;

export function SignInPage() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const done = async () => {
    await qc.invalidateQueries();
    await nav({ to: '/' });
  };
  const pw = useMutation({
    mutationFn: () => post('/v1/auth/login', { password, code }),
    onSuccess: done,
  });
  const pk = useMutation({
    mutationFn: async () => {
      const { state, options } = await post<{ state: string; options: never }>(
        '/v1/auth/passkey/options',
      );
      const response = await startAuthentication({ optionsJSON: options });
      await post('/v1/auth/passkey/verify', { state, response });
    },
    onSuccess: done,
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    pw.mutate();
  };
  return (
    <Frame title="Sign in">
      {passkeysSupported() && (
        <Button
          variant="primary"
          className="w-full"
          onClick={() => pk.mutate()}
          disabled={pk.isPending}
        >
          Sign in with a passkey
        </Button>
      )}
      <ErrorNote error={pk.error} />
      <form onSubmit={submit} className="space-y-4">
        <Field label="Password">
          <Input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </Field>
        <Field label="Code from your authenticator app">
          <Input
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
          />
        </Field>
        <ErrorNote error={pw.error} />
        <Button type="submit" className="w-full" disabled={pw.isPending}>
          Sign in
        </Button>
      </form>
    </Frame>
  );
}

export function SetupPage() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [step, setStep] = useState<{ state: string; secret: string; uri: string } | null>(null);
  const [qr, setQr] = useState('');
  const [code, setCode] = useState('');
  const done = async () => {
    await qc.invalidateQueries();
    await nav({ to: '/' });
  };
  useEffect(() => {
    if (step) void QRCode.toDataURL(step.uri, { margin: 1, width: 220 }).then(setQr);
  }, [step]);

  const pk = useMutation({
    mutationFn: async () => {
      const { state, options } = await post<{ state: string; options: never }>(
        '/v1/auth/setup/passkey/options',
        { name },
      );
      const response = await startRegistration({ optionsJSON: options });
      await post('/v1/auth/setup/passkey/verify', { state, response });
    },
    onSuccess: done,
  });
  const begin = useMutation({
    mutationFn: () =>
      post<{ state: string; totp_secret: string; otpauth_uri: string }>(
        '/v1/auth/setup/password/begin',
        { name, password },
      ),
    onSuccess: (r) => setStep({ state: r.state, secret: r.totp_secret, uri: r.otpauth_uri }),
  });
  const finish = useMutation({
    mutationFn: () => post('/v1/auth/setup/password/finish', { state: step!.state, code }),
    onSuccess: done,
  });

  if (step) {
    return (
      <Frame title="Add Everlit to your authenticator app">
        <p className="text-sm text-neutral-400">
          Scan this with your authenticator app, then type the 6-digit code it shows.
        </p>
        {qr && (
          <img
            src={qr}
            alt="Authenticator QR code"
            className="mx-auto rounded-lg bg-white p-2"
            width={220}
            height={220}
          />
        )}
        <p className="text-center font-mono text-xs break-all text-neutral-500">{step.secret}</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            finish.mutate();
          }}
          className="space-y-4"
        >
          <Field label="Code">
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
            />
          </Field>
          <ErrorNote error={finish.error} />
          <Button type="submit" variant="primary" className="w-full" disabled={finish.isPending}>
            Finish
          </Button>
        </form>
      </Frame>
    );
  }

  return (
    <Frame title="Create the owner account">
      <p className="text-sm text-neutral-400">
        This host has no owner yet. Only one person signs in to Everlit: you.
      </p>
      <Field label="Your name">
        <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
      </Field>
      {passkeysSupported() && (
        <>
          <Button
            variant="primary"
            className="w-full"
            disabled={!name || pk.isPending}
            onClick={() => pk.mutate()}
          >
            Use a passkey
          </Button>
          <ErrorNote error={pk.error} />
          <div className="text-center text-xs text-neutral-500">or</div>
        </>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          begin.mutate();
        }}
        className="space-y-4"
      >
        <Field
          label="Password"
          hint="At least 12 characters. You will also add a one-time code app."
        >
          <Input
            type="password"
            autoComplete="new-password"
            minLength={12}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <ErrorNote error={begin.error} />
        <Button
          type="submit"
          className="w-full"
          disabled={!name || password.length < 12 || begin.isPending}
        >
          Use a password and code
        </Button>
      </form>
    </Frame>
  );
}
