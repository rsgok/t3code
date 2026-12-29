import { McodeProviderApplication } from "./provider/application.js";
import { isModelProviderApiFormat } from "./provider/contract.js";

function safeEndpoint(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
      ? value
      : "";
  } catch {
    return "";
  }
}

export function failureHint(message) {
  const s = String(message ?? "");
  if (
    /insufficient[_ ](?:funds|balance|quota|credits)|402\b|out of credits|余额不足|额度不足|quota exceeded/i.test(
      s,
    )
  )
    return "MiniMax · Insufficient balance. Check billing or switch the model before retrying.";
  if (/\b429\b|rate[_ -]?limit|too many requests|限流/i.test(s))
    return "MiniMax · Rate limit reached. Wait for the limit to reset or select another provider.";
  if (
    /\b40[13]\b|authentication|invalid[_ ]api[_ ]key|unauthorized|sign in to minimax|needs.login|expired token/i.test(
      s,
    )
  )
    return "MiniMax · Authentication failed. Sign in with ~/.local/bin/t3-mcode login or update your custom API key in Providers.";
  if (
    /\b404\b|model[_ ]not[_ ]found|no such model|unknown model|model unavailable|unavailable model|model.*not available/i.test(
      s,
    )
  )
    return "MiniMax · Model unavailable. Refresh Providers and check the model ID and API format.";
  if (
    /ECONN|ENOTFOUND|connection error|network error|fetch failed|timed? ?out|socket hang up|offline|EAI_AGAIN/i.test(
      s,
    )
  )
    return "MiniMax · Connection interrupted. Check the network and endpoint, then retry in this thread.";
}

export async function control(api, request) {
  const providers = new McodeProviderApplication(api);
  const list = async () =>
    (await providers.snapshot()).providers.filter((p) => p.kind === "custom");
  const mcp = globalThis.__t3McpControl;
  let notice, probe;
  const { action, id } = request;
  if (action === "save" || action === "remove" || action === "test") {
    const current = id ? (await list()).find((p) => p.providerId === id) : undefined;
    if (id && (!current || current.readOnly || current.configRevision !== request.revision))
      throw new Error("Refresh connections before editing.");
    if (action === "remove") {
      if (!current) throw new Error("Connection not found");
      await providers.remove(id);
    } else if (action === "test") {
      if (!current) throw new Error("Connection not found");
      const result = await providers.test(id);
      notice = result.success
        ? "Connection verified"
        : (failureHint(result.status?.lastErrorMessage) ??
          "Connection failed. Check the endpoint, API format and model.");
    } else {
      const baseUrl = safeEndpoint(request.baseUrl?.trim());
      const name = request.name?.trim();
      const apiFormat = request.format;
      const apiKey = request.apiKey?.trim();
      const models = [...new Set(request.models.map((x) => x.trim()).filter(Boolean))].map(
        (modelId) => ({ modelId }),
      );
      if (!name || !models.length || !baseUrl || !isModelProviderApiFormat(apiFormat))
        throw new Error("Invalid connection");
      if (!apiKey && (!current || current.baseUrl !== baseUrl))
        throw new Error("A new key is required");
      const data = { name, baseUrl, apiFormat, models, ...(apiKey ? { apiKey } : {}) };
      if (current) {
        if (current.apiKeys?.length > 1 && (apiKey || baseUrl !== current.baseUrl))
          throw new Error("Multi-key connections require MiniMax Code.");
        await providers.update({ providerId: id, ...data });
      } else await providers.create(data);
    }
  } else if (action === "toggleMcp" || action === "testMcp") {
    if (!mcp || !id || !(await mcp.list()).some((x) => x.name === id))
      throw new Error("Only user-configured servers can be managed");
    if (action === "toggleMcp" && typeof request.enabled === "boolean")
      await mcp.setEnabled(id, request.enabled);
    else if (action === "testMcp") {
      const result = await mcp.test(id);
      probe = result;
      notice = result.success
        ? "MCP connection verified"
        : "MCP test failed. Check the server command, endpoint and authentication.";
    }
  } else if (action !== "list") throw new Error("Invalid action");
  const servers = await api.listMcpServers();
  const configured = mcp ? await mcp.list() : [];
  const names = new Set(configured.map((x) => x.name));
  return {
    notice,
    providers: (await list()).map((p) => ({
      id: p.providerId,
      name: p.name,
      baseUrl: safeEndpoint(p.baseUrl),
      format: p.apiFormat,
      revision: p.configRevision,
      readOnly: p.readOnly || !safeEndpoint(p.baseUrl),
      models: p.models.map((m) => m.modelId),
      hasKey: p.hasApiKey,
    })),
    servers: [...servers, ...configured.filter((m) => !servers.some((x) => x.name === m.name))].map(
      (s) => ({
        name: s.name,
        enabled: s.enabled !== false,
        editable: names.has(s.name) && !s.sourceScope,
        status:
          probe && id === s.name
            ? probe.success
              ? "connected"
              : "failed"
            : s.enabled === false
              ? "disabled"
              : (s.status ?? (s.available ? "available" : "configured")),
        tools: probe && id === s.name ? (probe.tools ?? []) : (s.tools ?? []).map((t) => t.name),
        error:
          probe && id === s.name && !probe.success
            ? notice
            : s.error
              ? (failureHint(s.error) ??
                "Server unavailable. Check command, endpoint and authentication.")
              : undefined,
      }),
    ),
  };
}
