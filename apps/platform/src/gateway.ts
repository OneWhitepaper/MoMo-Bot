import type { Pool } from "pg";
import type { GatewaySummary, OrganizationRole, UsageResponse } from "@momo/platform-contracts";

import { billingAccountState, billingModels, billingUsage, organizationAccount } from "./billing-accounts.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";

export interface GatewayContext {
  organizationId: string;
  userId: string;
  role: OrganizationRole;
}

export interface GatewayClient {
  summary(context: GatewayContext): Promise<GatewaySummary>;
  usage(context: GatewayContext): Promise<UsageResponse>;
}

export const unavailableGateway: GatewayClient = {
  async summary() { return { status: "unavailable", balance: null, models: [] }; },
  async usage() { return { status: "unavailable", records: [], total: null, currency: null }; },
};

export function managedGatewayClient(pool: Pool, gateway: NewApiGateway): GatewayClient {
  return {
    async summary({ userId, organizationId }) {
      const account = await organizationAccount(pool, userId, organizationId);
      if (!account) return { status: "unavailable", balance: null, models: [] };
      const view = await billingAccountState(account, gateway);
      if (view.status !== "ready" || !view.quota) return { status: "unavailable", balance: null, models: [] };
      const models = await billingModels(account, { limit: 50 }, gateway);
      if (models.status !== "ready") return { status: "unavailable", balance: null, models: [] };
      return { status: "ready", balance: null, models: models.items, nativeQuota: view.quota };
    },
    async usage({ userId, organizationId }) {
      const account = await organizationAccount(pool, userId, organizationId);
      if (!account) return { status: "unavailable", records: [], total: null, currency: null };
      const nativeUsage = await billingUsage(account, { limit: 50 }, gateway);
      return { status: nativeUsage.status === "ready" ? "ready" : "unavailable", records: [], total: null, currency: null, nativeUsage };
    },
  };
}
