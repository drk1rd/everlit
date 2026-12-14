import { useEffect, useState } from 'react';
import { Box, render, Static, Text, useApp, useInput } from 'ink';
import type { ApprovalView, SessionView } from '@everlit/protocol';
import type { SessionController } from './controller.js';
import { colors, type Io } from './io.js';
import { approvalPrompt, HELP_LINES, headerLine, renderEvent } from './render.js';

interface Line {
  id: number;
  text: string;
}

function App({ ctl, io }: { ctl: SessionController; io: Io }) {
  const c = colors(io);
  const { exit } = useApp();
  const [lines, setLines] = useState<Line[]>([]);
  const [session, setSession] = useState<SessionView>(ctl.session);
  const [streaming, setStreaming] = useState('');
  const [pending, setPending] = useState<ApprovalView | undefined>(undefined);
  const [input, setInput] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let n = 0;
    const add = (texts: string[]) =>
      setLines((prev) => [...prev, ...texts.map((text) => ({ id: n++, text }))]);
    add(HELP_LINES.map((l) => c.dim(l)).concat(''));
    ctl.on('event', (e) => {
      const r = renderEvent(e, c);
      if (r.length) add(r);
    });
    ctl.on('streaming', setStreaming);
    ctl.on('session', setSession);
    ctl.on('approval', setPending);
    ctl.on('notice', setNotice);
    ctl.on('end', () => exit());
    ctl.start();
  }, []);

  useInput((ch, key) => {
    if (key.escape) {
      ctl.interrupt();
      setNotice('stopping the current step…');
      return;
    }
    if (key.ctrl && ch === 'c') {
      ctl.end('detached');
      return;
    }
    if (pending && !input && (ch === 'y' || ch === 'n')) {
      void ctl.input(ch);
      return;
    }
    if (key.return) {
      const text = input;
      setInput('');
      if (text.trim()) {
        setNotice('');
        void ctl.input(text);
      }
      return;
    }
    if (key.backspace || key.delete) {
      setInput((v) => v.slice(0, -1));
      return;
    }
    if (ch && !key.ctrl && !key.meta) {
      // Fast typing and pastes arrive as one chunk: every line ending inside it submits the
      // text before it, in order; the rest stays in the input box.
      if (/[\r\n]/.test(ch)) {
        const parts = (input + ch).split(/\r\n|\r|\n/);
        const rest = parts.pop() ?? '';
        setInput(rest);
        setNotice('');
        void (async () => {
          for (const line of parts) if (line.trim()) await ctl.input(line);
        })();
        return;
      }
      setInput((v) => v + ch);
    }
  });

  return (
    <Box flexDirection="column">
      <Static items={lines}>{(l) => <Text key={l.id}>{l.text}</Text>}</Static>
      {streaming ? <Text>{streaming}</Text> : null}
      {pending ? <Text>{approvalPrompt(pending, c)}</Text> : null}
      {notice ? <Text dimColor>{notice}</Text> : null}
      <Box borderStyle="round" paddingX={1}>
        <Text>{`› ${input}`}</Text>
        <Text inverse> </Text>
      </Box>
      <Text dimColor>{headerLine(session, c)}</Text>
    </Box>
  );
}

/** The interactive session: Ink UI in a terminal. Resolves when the owner leaves. */
export function runTuiSession(
  ctl: SessionController,
  io: Io,
): Promise<'detached' | 'revoked' | 'tonight'> {
  return new Promise((resolve) => {
    let reason: 'detached' | 'revoked' | 'tonight' = 'detached';
    ctl.on('end', (r) => (reason = r));
    const app = render(<App ctl={ctl} io={io} />, { exitOnCtrlC: false });
    void app.waitUntilExit().then(() => {
      io.stdout.write(
        reason === 'detached'
          ? `${ctl.session.name} keeps running on the host. Run everlit to come back.\n`
          : '',
      );
      resolve(reason);
    });
  });
}
