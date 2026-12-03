import { preflightAgentStorage } from './schema';
import {
  SqliteServiceRequestStore,
  type ServiceRequestStore,
} from '../sessions/service-request-store';
import { type SqliteDatabase } from '../foundation/contracts/sqlite';
import { AgentRegistry } from '../sessions/sqlite-agent-registry';
import type { AgentIdentityRepository } from '../sessions/agent-identity';
import { SqliteAgentSessionStore, type TranscriptCodec } from '../sessions/sqlite-session-store';
import type { AgentSessionStore } from '../sessions/session-store';
import { SqliteRunReportStore } from '../agents/sqlite-run-report-store';
import type { MiaoRunReportStore } from '../agents/run-report';
import { SqliteHarnessStore } from '../harness/sqlite-store';
import type { HarnessStore } from '../harness/store';

/** Agent-owned records; the caller owns the database connection and key acquisition. */
export interface AgentPersistence {
  identities: AgentIdentityRepository;
  requests: ServiceRequestStore;
  sessions: AgentSessionStore;
  reports: MiaoRunReportStore;
  harness: HarnessStore;
}

export function createSqliteAgentPersistence(
  database: SqliteDatabase,
  storageKey: Uint8Array,
  codec?: TranscriptCodec,
): AgentPersistence {
  preflightAgentStorage(database);
  return {
    identities: new AgentRegistry(database),
    requests: new SqliteServiceRequestStore(database, storageKey),
    sessions: new SqliteAgentSessionStore(database, storageKey, codec),
    reports: new SqliteRunReportStore(database, { storageKey }),
    harness: new SqliteHarnessStore(database, storageKey),
  };
}
