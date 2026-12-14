import { ulid } from 'ulid';

/** A new ULID: sortable by creation time, safe in URLs. */
export function newId(): string {
  return ulid();
}

/** Current time as a UTC ISO string (the only time format stored by Everlit). */
export function nowIso(now: Date = new Date()): string {
  return now.toISOString();
}
