import { openDatabase, type Db } from './db.js';
import type Database from 'better-sqlite3';
import * as r from './repositories.js';

/** Every repository over one database connection. */
export class Store {
  readonly users: r.UsersRepo;
  readonly credentials: r.CredentialsRepo;
  readonly webSessions: r.WebSessionsRepo;
  readonly devices: r.DevicesRepo;
  readonly pairingCodes: r.PairingCodesRepo;
  readonly repos: r.ReposRepo;
  readonly sessions: r.SessionsRepo;
  readonly events: r.EventsRepo;
  readonly approvals: r.ApprovalsRepo;
  readonly handsCalls: r.HandsCallsRepo;
  readonly reports: r.ReportsRepo;
  readonly memoryNotes: r.MemoryNotesRepo;
  readonly push: r.PushSubscriptionsRepo;
  readonly settings: r.SettingsRepo;
  readonly environments: r.EnvironmentsRepo;
  readonly secrets: r.SecretsRepo;
  readonly ports: r.PortLeasesRepo;
  readonly flowStates: r.FlowStatesRepo;
  readonly github: r.GithubRepo;

  constructor(
    readonly db: Db,
    readonly sqlite: Database.Database,
  ) {
    this.users = new r.UsersRepo(db);
    this.credentials = new r.CredentialsRepo(db);
    this.webSessions = new r.WebSessionsRepo(db);
    this.devices = new r.DevicesRepo(db);
    this.pairingCodes = new r.PairingCodesRepo(db);
    this.repos = new r.ReposRepo(db);
    this.sessions = new r.SessionsRepo(db);
    this.events = new r.EventsRepo(db);
    this.approvals = new r.ApprovalsRepo(db);
    this.handsCalls = new r.HandsCallsRepo(db);
    this.reports = new r.ReportsRepo(db);
    this.memoryNotes = new r.MemoryNotesRepo(db);
    this.push = new r.PushSubscriptionsRepo(db);
    this.settings = new r.SettingsRepo(db);
    this.environments = new r.EnvironmentsRepo(db);
    this.secrets = new r.SecretsRepo(db);
    this.ports = new r.PortLeasesRepo(db);
    this.flowStates = new r.FlowStatesRepo(db);
    this.github = new r.GithubRepo(db);
  }

  static open(file: string): Store {
    const { db, sqlite } = openDatabase(file);
    return new Store(db, sqlite);
  }

  close(): void {
    this.sqlite.close();
  }
}
