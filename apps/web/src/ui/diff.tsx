import { useMemo, useState } from 'react';
import { cx } from './kit';

interface FileDiff {
  path: string;
  status: string;
  lines: string[];
  added: number;
  removed: number;
  binary: boolean;
}

/** Split a unified diff (git diff output) into files. */
export function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let cur: FileDiff | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(line);
      cur = {
        path: m?.[1] ?? line.slice(11),
        status: 'M',
        lines: [],
        added: 0,
        removed: 0,
        binary: false,
      };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file')) cur.status = 'A';
    else if (line.startsWith('deleted file')) cur.status = 'D';
    else if (line.startsWith('rename to ')) cur.status = 'R';
    else if (line.startsWith('Binary files')) cur.binary = true;
    else if (
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('similarity') ||
      line.startsWith('rename from') ||
      line.startsWith('new mode') ||
      line.startsWith('old mode')
    )
      continue;
    else {
      if (line.startsWith('+')) cur.added++;
      else if (line.startsWith('-')) cur.removed++;
      cur.lines.push(line);
    }
  }
  return files;
}

const statusTone: Record<string, string> = {
  A: 'text-white',
  D: 'text-neutral-500',
  R: 'text-neutral-300',
  M: 'text-neutral-300',
};

function FileBlock({ f }: { f: FileDiff }) {
  const [open, setOpen] = useState(f.lines.length < 400);
  return (
    <div className="overflow-hidden rounded-sm border border-neutral-800">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 bg-neutral-900 px-3 py-2 text-left text-sm"
      >
        <span className={cx('w-4 font-mono text-xs', statusTone[f.status] ?? '')}>{f.status}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-neutral-200">
          {f.path}
        </span>
        <span className="shrink-0 font-mono text-xs">
          <span className="text-neutral-200">+{f.added}</span>{' '}
          <span className="text-neutral-500">−{f.removed}</span>
        </span>
      </button>
      {open && (
        <div className="overflow-x-auto bg-neutral-950">
          {f.binary ? (
            <p className="px-3 py-2 text-xs text-neutral-500">Binary file</p>
          ) : (
            <pre className="min-w-full py-1 font-mono text-[12.5px] leading-5">
              {f.lines.map((l, i) => (
                <div
                  key={i}
                  className={cx(
                    'px-3 whitespace-pre',
                    l.startsWith('+') && 'bg-neutral-800/70 text-white',
                    l.startsWith('-') && 'bg-neutral-950 text-neutral-500',
                    l.startsWith('@@') && 'text-neutral-500',
                    !/^[+\-@]/.test(l) && 'text-neutral-400',
                  )}
                >
                  {l || ' '}
                </div>
              ))}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export function DiffView({
  diff,
  files,
}: {
  diff: string;
  files: { path: string; status: string }[];
}) {
  const parsed = useMemo(() => parseDiff(diff), [diff]);
  const added = parsed.reduce((n, f) => n + f.added, 0);
  const removed = parsed.reduce((n, f) => n + f.removed, 0);
  return (
    <div className="space-y-3">
      <p className="text-sm text-neutral-400">
        {files.length} file{files.length === 1 ? '' : 's'} changed ·{' '}
        <span className="text-neutral-200">+{added}</span>{' '}
        <span className="text-neutral-500">−{removed}</span>
      </p>
      {parsed.map((f) => (
        <FileBlock key={f.path} f={f} />
      ))}
    </div>
  );
}
