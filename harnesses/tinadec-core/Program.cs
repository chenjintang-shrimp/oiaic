using System.ClientModel;
using Anthropic.SDK;
using Microsoft.Extensions.AI;
using Oiaic.Harnesses.TinadecCore;
using OpenAI;

static string? GetArg(string[] args, string flag, string? envVar = null)
{
    for (var i = 0; i < args.Length - 1; i++)
    {
        if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase))
            return args[i + 1];
    }
    return envVar is null ? null : Environment.GetEnvironmentVariable(envVar);
}

static bool HasFlag(string[] args, string flag) =>
    args.Any(a => string.Equals(a, flag, StringComparison.OrdinalIgnoreCase));

var mcpUrl = GetArg(args, "--mcp-url", "OIAIC_MCP_URL");
var seatToken = GetArg(args, "--seat-token", "OIAIC_SEAT_TOKEN");
var harnessSecret = GetArg(args, "--harness-secret", "OIAIC_HARNESS_SECRET");
var handshakeOnly = HasFlag(args, "--handshake-only");

if (string.IsNullOrWhiteSpace(mcpUrl) || string.IsNullOrWhiteSpace(seatToken))
{
    Console.Error.WriteLine(
        "usage: oiaic-tinadec-core-harness --mcp-url <url> --seat-token <token> " +
        "[--harness-secret <secret>] [--handshake-only] " +
        "[--provider openai|anthropic] [--llm-url <url>] [--llm-key <key>] [--model <id>] " +
        "[--system-prompt-file <path>] [--max-turns <n>]");
    return 2;
}

using var mcp = new OiaicMcpClient(mcpUrl, seatToken, harnessSecret);
var provider = new OiaicToolProvider(mcp);

try
{
    var manifest = await provider.EnsureStartedAsync(string.Empty);
    if (handshakeOnly)
    {
        Console.WriteLine(
            $"HANDSHAKE_OK seat={mcp.ContestantId} session={mcp.SessionId} " +
            $"tools={manifest.Tools.Count} manifest={manifest.ManifestHash}");
        return 0;
    }

    var llmProvider = (GetArg(args, "--provider", "OIAIC_LLM_PROVIDER") ?? "openai").ToLowerInvariant();
    var llmUrl = GetArg(args, "--llm-url", "OIAIC_LLM_URL") ?? "http://127.0.0.1:3425/v1";
    var llmKey = GetArg(args, "--llm-key", "OIAIC_LLM_API_KEY") ?? "sk-local";
    var modelId = GetArg(args, "--model", "OIAIC_MODEL");
    if (string.IsNullOrWhiteSpace(modelId))
    {
        Console.Error.WriteLine("error: --model (or OIAIC_MODEL) is required unless --handshake-only is set.");
        return 2;
    }

    var maxTurns = int.TryParse(GetArg(args, "--max-turns"), out var parsedTurns) && parsedTurns > 0
        ? parsedTurns
        : 500;

    var sysPromptFile = GetArg(args, "--system-prompt-file", "OIAIC_SYSTEM_PROMPT_FILE");
    var systemPrompt = !string.IsNullOrWhiteSpace(sysPromptFile) && File.Exists(sysPromptFile)
        ? await File.ReadAllTextAsync(sysPromptFile)
        : "You are a contestant in an OIAIC programming contest. Interact strictly through the provided tools.";

    using var chatClient = CreateChatClient(llmProvider, llmUrl, llmKey, modelId);
    var harness = new OiaicSingleAgentHarness(chatClient, provider, mcp);
    await harness.RunAsync(
        systemPrompt,
        "Contest session initialized. Begin by calling look to inspect the contest machine.",
        modelId,
        maxTurns);
    return 0;
}
catch (Exception ex)
{
    Console.Error.WriteLine($"[oiaic-tinadec-harness] fatal: {ex.Message}");
    return 1;
}
finally
{
    await provider.ShutdownAsync();
}

static IChatClient CreateChatClient(string provider, string baseUrl, string apiKey, string modelId)
{
    if (provider == "anthropic")
    {
        // Anthropic.SDK's MessagesEndpoint implements IChatClient directly; ModelId is sent via ChatOptions.
        var anthropic = new AnthropicClient(apiKey);
        return anthropic.Messages;
    }

    var clientOpts = new OpenAIClientOptions { Endpoint = new Uri(baseUrl.TrimEnd('/')) };
    var openAi = new OpenAIClient(new ApiKeyCredential(apiKey), clientOpts);
    return openAi.GetChatClient(modelId).AsIChatClient();
}
