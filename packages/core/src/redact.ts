const MIN_SECRET_LENGTH = 6;

/**
 * Replaces known secret values with [redacted:NAME] in strings and nested objects.
 * A backstop: secrets should never reach events or logs in the first place.
 */
export class Redactor {
  private secrets = new Map<string, string>();

  add(name: string, value: string | undefined): void {
    if (value && value.length >= MIN_SECRET_LENGTH) this.secrets.set(value, name);
  }

  remove(value: string): void {
    this.secrets.delete(value);
  }

  get size(): number {
    return this.secrets.size;
  }

  redactString(text: string): string {
    let out = text;
    for (const [value, name] of this.secrets) {
      if (out.includes(value)) out = out.split(value).join(`[redacted:${name}]`);
    }
    return out;
  }

  redact<T>(value: T): T {
    if (this.secrets.size === 0) return value;
    if (typeof value === 'string') return this.redactString(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.redact(v)) as T;
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.redact(v);
      return out as T;
    }
    return value;
  }
}
