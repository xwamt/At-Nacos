import type { z } from 'zod';
import type { NacosInstanceConfigManager } from '../config/NacosInstanceConfigManager';
import type { NacosInstanceConfig } from '../config/schema';
import type { NacosCertTrustStore, NacosCertVerifier } from '../nacos/NacosCertTrustStore';
import type { NacosClient } from '../nacos/NacosClient';
import { formatError } from '../utils/errors';
import type { AtNacosLog } from '../utils/logger';
import { redactSensitiveText } from '../utils/redaction';
import {
  describeZodError,
  nacosGetClusterNodesSchema,
  nacosGetConfigHistorySchema,
  nacosGetConfigSchema,
  nacosGetServiceSchema,
  nacosListConfigHistorySchema,
  nacosListConfigListenersSchema,
  nacosListConfigsSchema,
  nacosListInstancesSchema,
  nacosListListenedConfigsSchema,
  nacosListNamespacesSchema,
  nacosListServiceInstancesSchema,
  nacosListServiceSubscribersSchema,
  nacosListServicesSchema,
  type NacosGetClusterNodesInput,
  type NacosGetConfigHistoryInput,
  type NacosGetConfigInput,
  type NacosGetServiceInput,
  type NacosListConfigHistoryInput,
  type NacosListConfigListenersInput,
  type NacosListConfigsInput,
  type NacosListInstancesInput,
  type NacosListListenedConfigsInput,
  type NacosListNamespacesInput,
  type NacosListServiceInstancesInput,
  type NacosListServiceSubscribersInput,
  type NacosListServicesInput
} from '../mcp/bridgeSchemas';

const DEFAULT_SERVICE_GROUP = 'DEFAULT_GROUP';

export type NacosApiClientLike = Pick<
  NacosClient,
  | 'listNamespaces'
  | 'listConfigs'
  | 'getConfig'
  | 'listServices'
  | 'getService'
  | 'listInstances'
  | 'listClusterNodes'
  | 'getServerMetrics'
  | 'listConfigHistory'
  | 'getConfigHistory'
  | 'listConfigListeners'
  | 'listListenedConfigs'
  | 'listSubscribers'
>;

export type NacosAgentClientFactory = (
  instance: NacosInstanceConfig,
  certVerifier: NacosCertVerifier
) => Promise<NacosApiClientLike>;

export type ToolInvokeErrorCode = 'VALIDATION_ERROR' | 'NOT_FOUND' | 'INTERNAL_ERROR' | 'UNAVAILABLE';

export interface ToolInvokeSuccess {
  ok: true;
  result: unknown;
}

export interface ToolInvokeFailure {
  ok: false;
  code: ToolInvokeErrorCode;
  message: string;
}

export type ToolInvokeResult = ToolInvokeSuccess | ToolInvokeFailure;

export interface NacosAgentToolServiceDependencies {
  configManager: Pick<NacosInstanceConfigManager, 'listInstances' | 'getInstance'>;
  certTrustStore: NacosCertTrustStore;
  createClient: NacosAgentClientFactory;
  log?: AtNacosLog;
}

export class NacosAgentToolService {
  private readonly configManager: Pick<NacosInstanceConfigManager, 'listInstances' | 'getInstance'>;
  private readonly certTrustStore: NacosCertTrustStore;
  private readonly createClient: NacosAgentClientFactory;
  private readonly log?: AtNacosLog;

  constructor(deps: NacosAgentToolServiceDependencies) {
    this.configManager = deps.configManager;
    this.certTrustStore = deps.certTrustStore;
    this.createClient = deps.createClient;
    this.log = deps.log;
  }

  async invoke(name: string, args: unknown): Promise<ToolInvokeResult> {
    switch (name) {
      case 'nacos_list_instances':
        return this.handleParsed(nacosListInstancesSchema, args, (input) => this.listInstances(input));
      case 'nacos_list_namespaces':
        return this.handleParsed(nacosListNamespacesSchema, args, (input) => this.listNamespaces(input));
      case 'nacos_list_configs':
        return this.handleParsed(nacosListConfigsSchema, args, (input) => this.listConfigs(input));
      case 'nacos_get_config':
        return this.handleParsed(nacosGetConfigSchema, args, (input) => this.getConfig(input));
      case 'nacos_list_services':
        return this.handleParsed(nacosListServicesSchema, args, (input) => this.listServices(input));
      case 'nacos_get_service':
        return this.handleParsed(nacosGetServiceSchema, args, (input) => this.getService(input));
      case 'nacos_list_service_instances':
        return this.handleParsed(nacosListServiceInstancesSchema, args, (input) =>
          this.listServiceInstances(input)
        );
      case 'nacos_get_cluster_nodes':
        return this.handleParsed(nacosGetClusterNodesSchema, args, (input) => this.getClusterNodes(input));
      case 'nacos_list_config_history':
        return this.handleParsed(nacosListConfigHistorySchema, args, (input) => this.listConfigHistory(input));
      case 'nacos_get_config_history':
        return this.handleParsed(nacosGetConfigHistorySchema, args, (input) => this.getConfigHistory(input));
      case 'nacos_list_config_listeners':
        return this.handleParsed(nacosListConfigListenersSchema, args, (input) =>
          this.listConfigListeners(input)
        );
      case 'nacos_list_listened_configs':
        return this.handleParsed(nacosListListenedConfigsSchema, args, (input) =>
          this.listListenedConfigs(input)
        );
      case 'nacos_list_service_subscribers':
        return this.handleParsed(nacosListServiceSubscribersSchema, args, (input) =>
          this.listServiceSubscribers(input)
        );
      default:
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `Unknown MCP tool: ${name}`
        };
    }
  }

  private async handleParsed<T>(
    schema: z.ZodType<T>,
    args: unknown,
    handler: (input: T) => Promise<ToolInvokeResult>
  ): Promise<ToolInvokeResult> {
    const parsed = schema.safeParse(args ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: describeZodError(parsed.error)
      };
    }
    try {
      return await handler(parsed.data);
    } catch (error) {
      const message = formatError(error);
      this.log?.error(`Tool invocation failed: ${message}`);
      return {
        ok: false,
        code: 'INTERNAL_ERROR',
        message
      };
    }
  }

  private async resolveInstance(instanceId: string): Promise<
    | { ok: true; instance: NacosInstanceConfig; client: NacosApiClientLike }
    | { ok: false; failure: ToolInvokeFailure }
  > {
    const instance = await this.configManager.getInstance(instanceId);
    if (!instance) {
      return {
        ok: false,
        failure: {
          ok: false,
          code: 'NOT_FOUND',
          message: `Nacos instance not found: ${instanceId}`
        }
      };
    }
    if (!instance.allowBackgroundAccess) {
      return {
        ok: false,
        failure: {
          ok: false,
          code: 'UNAVAILABLE',
          message: `Nacos instance ${instance.label} (${instanceId}) does not allow background Agent access.`
        }
      };
    }

    const certTrustStore = this.certTrustStore;
    const certVerifier: NacosCertVerifier = {
      async verify(host: string, port: number, fingerprint: string): Promise<boolean> {
        const status = await certTrustStore.check(host, port, fingerprint);
        return status === 'trusted';
      }
    };

    const client = await this.createClient(instance, certVerifier);
    return { ok: true, instance, client };
  }

  private async listInstances(_input: NacosListInstancesInput): Promise<ToolInvokeResult> {
    const allowed = await this.listAuthorizedInstancesForHealth();
    return {
      ok: true,
      result: {
        instances: allowed.map((inst) => ({
          id: inst.id,
          label: inst.label,
          serverUrl: inst.serverUrl
        }))
      }
    };
  }

  /**
   * Read-only local-config listing for Bridge `GET /health.targets` (v1 §7.4).
   * Enforces `allowBackgroundAccess === true` with zero remote HTTP I/O.
   */
  async listAuthorizedInstancesForHealth(): Promise<Array<{ id: string; label: string; serverUrl: string }>> {
    const all = await this.configManager.listInstances();
    return all
      .filter((inst) => inst.allowBackgroundAccess)
      .map((inst) => ({
        id: inst.id,
        label: inst.label,
        serverUrl: inst.serverUrl
      }));
  }

  private async listNamespaces(input: NacosListNamespacesInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const namespaces = await resolved.client.listNamespaces();
    return {
      ok: true,
      result: { namespaces }
    };
  }

  private async listConfigs(input: NacosListConfigsInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const page = await resolved.client.listConfigs({
      namespaceId: input.namespaceId ?? '',
      group: input.group,
      dataId: input.dataId,
      searchMode: input.search,
      type: input.type,
      configTags: input.configTags,
      appName: input.appName,
      pageNo: input.pageNo ?? 1,
      pageSize: input.pageSize ?? 100
    });
    const items = page.items.map((item) => {
      const { content: _content, ...rest } = item as typeof item & { content?: string };
      return rest;
    });
    return {
      ok: true,
      result: {
        totalCount: page.totalCount,
        pageNo: input.pageNo ?? 1,
        pageSize: input.pageSize ?? 100,
        items
      }
    };
  }

  private async getConfig(input: NacosGetConfigInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const detail = await resolved.client.getConfig({
      namespaceId: input.namespaceId ?? '',
      group: input.group,
      dataId: input.dataId
    });

    if (!detail) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `Configuration not found: group=${input.group}, dataId=${input.dataId}`
      };
    }

    const isRaw = input.raw === true;
    const content = isRaw ? detail.content : redactSensitiveText(detail.content);

    return {
      ok: true,
      result: {
        ...detail,
        content,
        isRedacted: !isRaw
      }
    };
  }

  private async listServices(input: NacosListServicesInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const page = await resolved.client.listServices({
      namespaceId: input.namespaceId ?? '',
      group: input.group,
      serviceName: input.serviceName,
      ignoreEmptyService: input.ignoreEmptyService ?? true,
      pageNo: input.pageNo ?? 1,
      pageSize: input.pageSize ?? 100
    });

    return {
      ok: true,
      result: {
        totalCount: page.totalCount,
        count: page.items.length,
        services: page.items
      }
    };
  }

  private async getService(input: NacosGetServiceInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const detail = await resolved.client.getService({
      namespaceId: input.namespaceId ?? '',
      group: input.group ?? DEFAULT_SERVICE_GROUP,
      serviceName: input.serviceName
    });
    if (!detail) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `Service not found: group=${input.group ?? DEFAULT_SERVICE_GROUP}, serviceName=${input.serviceName}`
      };
    }
    return { ok: true, result: detail };
  }

  private async listServiceInstances(input: NacosListServiceInstancesInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const instances = await resolved.client.listInstances({
      namespaceId: input.namespaceId ?? '',
      group: input.group ?? DEFAULT_SERVICE_GROUP,
      serviceName: input.serviceName,
      cluster: input.cluster
    });
    return { ok: true, result: { instances } };
  }

  private async getClusterNodes(input: NacosGetClusterNodesInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    // Independent reads, fetched together as the cluster status panel does.
    // Each keeps its own fallback so one failing endpoint does not drop the
    // other's answer.
    const [nodes, metrics] = await Promise.all([
      resolved.client.listClusterNodes().catch(() => []),
      resolved.client.getServerMetrics().catch(() => undefined)
    ]);

    return {
      ok: true,
      result: {
        nodes,
        metrics
      }
    };
  }

  private async listConfigHistory(input: NacosListConfigHistoryInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const page = await resolved.client.listConfigHistory({
      namespaceId: input.namespaceId ?? '',
      group: input.group,
      dataId: input.dataId,
      pageNo: input.pageNo ?? 1,
      pageSize: input.pageSize ?? 100
    });
    return { ok: true, result: page };
  }

  private async getConfigHistory(input: NacosGetConfigHistoryInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const detail = await resolved.client.getConfigHistory({
      namespaceId: input.namespaceId ?? '',
      group: input.group,
      dataId: input.dataId,
      nid: input.nid
    });
    if (!detail) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `Configuration history not found: nid=${input.nid}`
      };
    }
    const isRaw = input.raw === true;
    return {
      ok: true,
      result: {
        ...detail,
        content: isRaw ? detail.content : redactSensitiveText(detail.content),
        isRedacted: !isRaw
      }
    };
  }

  private async listConfigListeners(input: NacosListConfigListenersInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const listeners = await resolved.client.listConfigListeners({
      namespaceId: input.namespaceId ?? '',
      group: input.group,
      dataId: input.dataId,
      aggregation: input.aggregation ?? true
    });
    return { ok: true, result: { listeners } };
  }

  private async listListenedConfigs(input: NacosListListenedConfigsInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const configs = await resolved.client.listListenedConfigs({
      namespaceId: input.namespaceId ?? '',
      ip: input.ip,
      aggregation: input.aggregation ?? true
    });
    return { ok: true, result: { configs } };
  }

  private async listServiceSubscribers(input: NacosListServiceSubscribersInput): Promise<ToolInvokeResult> {
    const resolved = await this.resolveInstance(input.instanceId);
    if (!resolved.ok) {
      return resolved.failure;
    }
    const subscribers = await resolved.client.listSubscribers({
      namespaceId: input.namespaceId ?? '',
      group: input.group ?? DEFAULT_SERVICE_GROUP,
      serviceName: input.serviceName,
      aggregation: input.aggregation ?? true
    });
    return { ok: true, result: { subscribers } };
  }
}
