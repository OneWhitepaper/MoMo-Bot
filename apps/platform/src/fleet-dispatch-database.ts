import type { Pool, PoolClient } from "pg";
import { transaction } from "./database.ts";

export function fleetDispatchTransaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  return transaction(pool, async client => {
    await client.query("SET LOCAL lock_timeout='1500ms'; SET LOCAL statement_timeout='3s'");
    return operation(client);
  });
}
