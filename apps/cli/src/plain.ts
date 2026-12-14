import type { SessionController } from './controller.js';
import { linesOf } from './lines.js';
import { approvalPrompt, headerLine, renderEvent } from './render.js';
import { colors, out, type Io } from './io.js';

/**
 * The session as plain lines, for pipes and scripts: history then live events on stdout,
 * one message (or slash command) per stdin line. Ends on /detach, end of input or the signal.
 */
export function runPlainSession(
  ctl: SessionController,
  io: Io,
): Promise<'detached' | 'revoked' | 'tonight'> {
  const c = colors(io);
  out(io, headerLine(ctl.session, c));
  return new Promise((resolve) => {
    ctl.on('event', (e) => {
      for (const line of renderEvent(e, c)) out(io, line);
    });
    ctl.on('approval', (a) => a && out(io, approvalPrompt(a, c)));
    ctl.on('notice', (m) => out(io, c.dim(`· ${m}`)));
    ctl.on('replayed', () => out(io, c.dim(`· live (${ctl.session.state.replace(/_/g, ' ')})`)));
    const reader = linesOf(io);
    reader.onLine((line) => void ctl.input(line));
    reader.onClose(() => ctl.end('detached'));
    io.signal?.addEventListener('abort', () => ctl.end('detached'));
    ctl.on('end', (reason) => {
      if (reason === 'detached')
        out(
          io,
          c.dim(`· detached; ${ctl.session.name} keeps running on the host (everlit to come back)`),
        );
      resolve(reason);
    });
    ctl.start();
  });
}
