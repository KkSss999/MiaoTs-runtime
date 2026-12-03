import type {
  AgentServiceCommandRequest,
  AgentServiceResponse,
  AgentSessionReference,
} from '../contracts/agent-service';
import type { SqliteDatabase } from '../foundation/contracts/index';
import { AgentStorageCipher } from '../storage/storage-cipher';
import { runStorageMigrations } from '../foundation/storage/index';

/** Delivery receipts only. Task and execution state remain exclusively in Harness. */
export interface ServiceRequestRecord {
  requestId: string;
  generation: string | number;
  name: AgentServiceCommandRequest['name'];
  fingerprint: string;
  status: 'pending' | 'confirmed' | 'failed';
  revision: number;
  response: AgentServiceResponse | null;
  /** Stored before input dispatch so even an uncertain response remains bound to its Session. */
  inputTarget?: AgentSessionReference;
  /** Cancellation binding persists before the queue changes, so its receipt can be recovered. */
  inputCancellation?: { target: AgentSessionReference; inputId: string; expectedRevision: number };
  inputTransfer?: {
    source: AgentSessionReference;
    target: AgentSessionReference;
    expectedSourceRevision: number;
    expectedTargetRevision: number;
    migrationId: string;
  };
  sessionCreate?: { workspaceId: string; agentId: string };
}
export interface ServiceRequestStore {
  readonly durable: boolean;
  get(requestId: string): ServiceRequestRecord | null;
  begin(record: ServiceRequestRecord): void;
  settle(requestId: string, response: AgentServiceResponse): void;
}
export class MemoryServiceRequestStore implements ServiceRequestStore {
  readonly durable = false;
  private readonly records = new Map<string, ServiceRequestRecord>();
  get(id: string) {
    const value = this.records.get(id);
    return value ? structuredClone(value) : null;
  }
  begin(record: ServiceRequestRecord) {
    if (this.records.has(record.requestId)) throw new Error('SERVICE_REQUEST_EXISTS');
    this.records.set(record.requestId, structuredClone(record));
  }
  settle(id: string, response: AgentServiceResponse) {
    const record = this.records.get(id);
    if (!record) throw new Error('SERVICE_REQUEST_MISSING');
    this.records.set(id, {
      ...record,
      status: response.ok ? 'confirmed' : 'failed',
      revision: record.revision + 1,
      response: structuredClone(response),
    });
  }
}
export class SqliteServiceRequestStore implements ServiceRequestStore {
  readonly durable = true;
  private readonly cipher: AgentStorageCipher;
  constructor(
    private readonly db: SqliteDatabase,
    key: Uint8Array,
  ) {
    this.cipher = new AgentStorageCipher(key);
    runStorageMigrations(db, {
      scope: 'agent-service-request',
      adoptLegacy: () => 0,
      migrations: [
        {
          version: 1,
          name: 'delivery-receipts',
          up: (connection) =>
            connection.exec(
              'CREATE TABLE IF NOT EXISTS agent_service_requests (request_id TEXT PRIMARY KEY, content TEXT NOT NULL)',
            ),
        },
      ],
    });
  }
  get(id: string): ServiceRequestRecord | null {
    const row = this.db
      .prepare('SELECT content FROM agent_service_requests WHERE request_id=?')
      .get(id) as { content: string } | undefined;
    return row ? JSON.parse(this.cipher.decryptText(row.content, `service-request:${id}`)) : null;
  }
  begin(record: ServiceRequestRecord): void {
    this.db
      .prepare('INSERT INTO agent_service_requests VALUES (?,?)')
      .run(
        record.requestId,
        this.cipher.encryptText(JSON.stringify(record), `service-request:${record.requestId}`),
      );
  }
  settle(id: string, response: AgentServiceResponse): void {
    const record = this.get(id);
    if (!record) throw new Error('SERVICE_REQUEST_MISSING');
    const next = {
      ...record,
      status: response.ok ? 'confirmed' : 'failed',
      revision: record.revision + 1,
      response,
    };
    this.db
      .prepare('UPDATE agent_service_requests SET content=? WHERE request_id=?')
      .run(this.cipher.encryptText(JSON.stringify(next), `service-request:${id}`), id);
  }
}
