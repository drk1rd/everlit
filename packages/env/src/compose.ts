import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/** A port a compose service publishes, and the Everlit variables that name its host port. */
export interface PublishedPort {
  service: string;
  image?: string;
  containerPort: string;
  /** e.g. ["EVERLIT_DB_PORT", "EVERLIT_PG_PORT"]: the first is canonical, the rest aliases. */
  vars: string[];
}

export interface ComposePlan {
  ports: PublishedPort[];
  /** Every EVERLIT_*_PORT variable the plan needs a value for, in a stable order. */
  vars: string[];
}

type ComposeDoc = {
  services?: Record<
    string,
    { image?: string; ports?: unknown[]; container_name?: string } & Record<string, unknown>
  >;
} & Record<string, unknown>;

const PORT_VAR_RE = /\$\{?(EVERLIT_[A-Z0-9_]+_PORT(?:_\d+)?)\}?/g;

function serviceVar(service: string): string {
  return `EVERLIT_${service
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')}_PORT`;
}

/** Friendly aliases for well-known images (the spec's ${EVERLIT_PG_PORT}). */
function aliasFor(image: string | undefined): string | undefined {
  if (!image) return undefined;
  const name = image.split('/').pop()!.split(':')[0]!;
  if (/^(postgres|postgis)/.test(name)) return 'EVERLIT_PG_PORT';
  if (/^(mysql|mariadb)/.test(name)) return 'EVERLIT_MYSQL_PORT';
  if (/^(redis|valkey)/.test(name)) return 'EVERLIT_REDIS_PORT';
  if (/^mongo/.test(name)) return 'EVERLIT_MONGO_PORT';
  return undefined;
}

/** The container side of a compose port entry, or undefined if it cannot be read. */
function containerPortOf(entry: unknown): string | undefined {
  if (typeof entry === 'number') return String(entry);
  if (typeof entry === 'string') {
    const [spec, proto] = entry.split('/');
    const parts = spec!.split(':');
    const c = parts[parts.length - 1]!;
    return proto ? `${c}/${proto}` : c;
  }
  if (entry && typeof entry === 'object' && 'target' in entry) {
    const e = entry as { target: unknown; protocol?: unknown };
    return e.protocol ? `${String(e.target)}/${String(e.protocol)}` : String(e.target);
  }
  return undefined;
}

function parse(text: string): ComposeDoc {
  const doc = parseYaml(text) as ComposeDoc | null;
  if (!doc || typeof doc !== 'object')
    throw new Error('the compose file is empty or not a mapping');
  return doc;
}

/** Which host ports a compose file needs and the variables that will name them. */
export function planCompose(text: string): ComposePlan {
  const doc = parse(text);
  const ports: PublishedPort[] = [];
  const usedAliases = new Set<string>();
  for (const [service, svc] of Object.entries(doc.services ?? {})) {
    (svc?.ports ?? []).forEach((entry, i) => {
      const containerPort = containerPortOf(entry);
      if (!containerPort) return;
      const base = serviceVar(service);
      const vars = [i === 0 ? base : `${base}_${i + 1}`];
      const alias = i === 0 ? aliasFor(svc.image) : undefined;
      if (alias && !usedAliases.has(alias) && alias !== vars[0]) {
        usedAliases.add(alias);
        vars.push(alias);
      }
      ports.push({ service, image: svc.image, containerPort, vars });
    });
  }
  const vars: string[] = [];
  const add = (v: string) => {
    if (!vars.includes(v)) vars.push(v);
  };
  for (const p of ports) add(p.vars[0]!);
  // Variables the file itself references (e.g. "${EVERLIT_PG_PORT}:5432") also need values.
  for (const m of text.matchAll(PORT_VAR_RE)) {
    const v = m[1]!;
    if (!ports.some((p) => p.vars.includes(v))) add(v);
  }
  return { ports, vars };
}

/**
 * Assign concrete ports: canonical variables get consecutive ports from `base`, aliases share
 * their canonical port.
 */
export function assignPorts(plan: ComposePlan, base: number): Record<string, number> {
  const out: Record<string, number> = {};
  plan.vars.forEach((v, i) => (out[v] = base + i));
  for (const p of plan.ports) for (const alias of p.vars.slice(1)) out[alias] = out[p.vars[0]!]!;
  return out;
}

/**
 * Rewrite a compose file for one repo: every published port is bound to 127.0.0.1 on its
 * assigned host port (never all interfaces), and container_name is dropped so projects
 * cannot collide. Everything else is left as written.
 */
export function renderCompose(
  text: string,
  plan: ComposePlan,
  assigned: Record<string, number>,
): string {
  const doc = parse(text);
  for (const [service, svc] of Object.entries(doc.services ?? {})) {
    if (!svc) continue;
    delete svc.container_name;
    if (!Array.isArray(svc.ports)) continue;
    const mine = plan.ports.filter((p) => p.service === service);
    svc.ports = svc.ports.map((entry, i) => {
      const p = mine[i];
      if (!p) return entry;
      const host = assigned[p.vars[0]!];
      return `127.0.0.1:${host}:${p.containerPort}`;
    });
  }
  let out = stringifyYaml(doc, { lineWidth: 0 });
  // Resolve EVERLIT_*_PORT references elsewhere in the file (environment, healthchecks, ...).
  out = out.replace(PORT_VAR_RE, (whole, name: string) =>
    assigned[name] !== undefined ? String(assigned[name]) : whole,
  );
  return out;
}
