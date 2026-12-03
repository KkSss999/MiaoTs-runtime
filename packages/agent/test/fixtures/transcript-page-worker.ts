import { AgentServiceClient } from '../../src/client/agent-service-client';
import { createInProcessAgentTransport } from '../../src/client/local-transport';
import { createAgentApplication } from '../../src/server/agent-application';
import { openAgentDatabase } from '../../src/storage/open-agent-database';
import type { AgentSessionReference } from '../../src/contracts/agent-service';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [path, reference] = process.argv.slice(2);
if (!path || !reference) throw new Error('A database and session reference are required.');
const database = openAgentDatabase({
  path,
  storageKey: readFileSync(join(dirname(path), 'storage.key')),
});
const app = createAgentApplication({
  persistence: database.persistence,
  runtime: { faux: true, env: {} },
});
const client = new AgentServiceClient(createInProcessAgentTransport(app.service));
try {
  await client.start('restart-worker-start');
  const result = await client.query(
    'session.transcript',
    {
      target: JSON.parse(reference) as AgentSessionReference,
      from: 120,
      limit: 20,
    },
    'restart-worker-page',
  );
  process.stdout.write(JSON.stringify(result));
} finally {
  client.dispose();
  await app.close();
  database.close();
}
