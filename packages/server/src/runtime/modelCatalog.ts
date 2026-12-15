import type { AvailableModel, ProviderKind } from "@riftor/contracts";
import type { RiftorStores } from "../db/stores.ts";
import { notFound } from "../expectedError.ts";
import { normalizeAvailableModels } from "./agentMessages.ts";
import type { NodeHub } from "./nodeHub.ts";
import { PiRpcClient } from "./piRpcClient.ts";
import { buildSessionBaseEnv } from "./sessionEnv.ts";
import { buildSshBareRpcLaunch } from "./sshTransport.ts";

/** Asks the agent on a machine which models it can use. */
export class ModelCatalog {
  private readonly cache = new Map<string, { fetchedAt: number; models: AvailableModel[] }>();

  constructor(
    private readonly stores: RiftorStores,
    private readonly nodeHub?: NodeHub,
  ) {}

  async list(
    machineId: string,
    provider: ProviderKind = "omp",
    refresh = false,
  ): Promise<AvailableModel[]> {
    return (await this.probe(machineId, provider, refresh)).models;
  }

  /**
   * Like `list`, but reports whether the list came from a failed
   * check (`error` set, models possibly from a stale cache) versus a provider that
   * genuinely answered — so readiness diagnostics can tell "no credentials" apart
   * from "could not ask". Successful answers are cached for 60s.
   */
  async probe(
    machineId: string,
    provider: ProviderKind = "omp",
    refresh = false,
  ): Promise<{ models: AvailableModel[]; error?: string }> {
    const machine = this.stores.getMachine(machineId);
    if (!machine) throw notFound("Machine", machineId);

    const cacheKey = `${machineId}:${provider}`;
    const cached = this.cache.get(cacheKey);
    if (!refresh && cached && Date.now() - cached.fetchedAt < 60_000) {
      return { models: cached.models };
    }

    const binary =
      provider === "pi"
        ? machine.capabilities.providers.pi || "pi"
        : machine.capabilities.providers.omp || "omp";
    const failed = (err: unknown) => ({
      models: cached?.models ?? [],
      error: err instanceof Error ? err.message : String(err),
    });

    if (machine.kind === "remote_daemon") {
      if (!this.nodeHub || !this.nodeHub.isConnected(machine.id)) {
        return failed("Node daemon is offline");
      }
      try {
        const models = await this.nodeHub.listRemoteModels(machine.id, provider, binary);
        this.cache.set(cacheKey, { fetchedAt: Date.now(), models });
        return { models };
      } catch (err) {
        return failed(err);
      }
    }

    let command = binary;
    let args = ["--mode", "rpc", "--no-session", "--no-extensions"];
    if (machine.kind === "ssh") {
      const sshLaunch = buildSshBareRpcLaunch(machine, binary);
      command = sshLaunch.command;
      args = sshLaunch.args;
    }

    const client = new PiRpcClient({
      command,
      args,
      ...(machine.kind === "local" ? { env: buildSessionBaseEnv(process.env, "tester", {}) } : {}),
    });
    try {
      client.start();
      const raw = await client.getAvailableModels(10_000);
      const models = normalizeAvailableModels(raw);
      this.cache.set(cacheKey, { fetchedAt: Date.now(), models });
      return { models };
    } catch (err) {
      return failed(err);
    } finally {
      client.stop();
    }
  }
}
