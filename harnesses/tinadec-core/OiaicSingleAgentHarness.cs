using System.Text.Json;
using Microsoft.Extensions.AI;
using TinadecCore.Contracts.Dtos;

namespace Oiaic.Harnesses.TinadecCore;

/// <summary>
/// Minimal single-agent execution loop built on Microsoft.Extensions.AI 11 and
/// TinadecCore's declarative-tools governance invariant: every tool passed to
/// the model is an uncallable <see cref="AIFunctionDeclaration"/>; execution
/// flows strictly through <see cref="OiaicToolProvider"/>.
/// </summary>
public sealed class OiaicSingleAgentHarness(
    IChatClient chatClient,
    OiaicToolProvider toolProvider,
    OiaicMcpClient mcpClient)
{
    public sealed class DeclarationOnlyTool(
        string name,
        string description,
        JsonElement jsonSchema) : AIFunctionDeclaration
    {
        public override string Name => name;
        public override string Description => description;
        public override JsonElement JsonSchema => jsonSchema;
    }

    public async Task RunAsync(
        string systemPrompt,
        string initialUserPrompt,
        string? modelId = null,
        int maxTurns = 500,
        CancellationToken cancellationToken = default)
    {
        var manifest = await toolProvider.EnsureStartedAsync(string.Empty, cancellationToken)
            .ConfigureAwait(false);

        Console.WriteLine(
            $"[oiaic-tinadec-harness] Connected seat={mcpClient.ContestantId} " +
            $"tools={manifest.Tools.Count} manifest={manifest.ManifestHash?[..12]}");

        var declarations = manifest.Tools
            .Select(t => (AITool)new DeclarationOnlyTool(t.Id, t.Description, t.InputSchema))
            .ToList();

        var options = new ChatOptions
        {
            Tools = declarations,
            Instructions = systemPrompt,
            ModelId = modelId,
        };

        var messages = new List<ChatMessage>
        {
            new(ChatRole.User, initialUserPrompt),
        };

        long callSeq = 0;

        for (var turn = 0; turn < maxTurns && !cancellationToken.IsCancellationRequested; turn++)
        {
            ChatResponse response;
            try
            {
                response = await chatClient.GetResponseAsync(messages, options, cancellationToken)
                    .ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }

            foreach (var msg in response.Messages)
            {
                messages.Add(msg);
            }

            var thinkingParts = response.Messages
                .SelectMany(m => m.Contents.OfType<TextReasoningContent>())
                .Select(r => r.Text)
                .Where(t => !string.IsNullOrWhiteSpace(t))
                .ToArray();

            var textParts = response.Messages
                .SelectMany(m => m.Contents.OfType<TextContent>())
                .Select(t => t.Text)
                .Where(t => !string.IsNullOrWhiteSpace(t))
                .ToArray();

            if (thinkingParts.Length > 0 || textParts.Length > 0)
            {
                await mcpClient.PushTraceAsync(
                    thinkingParts.Length > 0 ? string.Join("\n\n", thinkingParts) : null,
                    textParts.Length > 0 ? string.Join("\n", textParts) : null,
                    cancellationToken).ConfigureAwait(false);
            }

            var toolCalls = response.Messages
                .SelectMany(m => m.Contents.OfType<FunctionCallContent>())
                .ToList();

            if (toolCalls.Count == 0)
            {
                Console.WriteLine($"[oiaic-tinadec-harness] Turn {turn + 1}: no tool calls, stopping.");
                break;
            }

            var toolResultContents = new List<AIContent>();
            var visualInjections = new List<ChatMessage>();
            var suspended = false;

            foreach (var call in toolCalls)
            {
                var callId = Interlocked.Increment(ref callSeq);
                JsonElement? argsElement = call.Arguments is null
                    ? null
                    : JsonSerializer.SerializeToElement(call.Arguments);

                ToolWireResponseDto wireRes;
                try
                {
                    wireRes = await toolProvider.CallAsync(
                        string.Empty,
                        new ToolWireRequestDto
                        {
                            ToolId = call.Name,
                            SessionId = mcpClient.SessionId ?? mcpClient.ContestantId,
                            ToolCallId = callId,
                            Approved = true,
                            Params = argsElement,
                        },
                        cancellationToken: cancellationToken).ConfigureAwait(false);
                }
                catch (OiaicUnauthorizedException ex)
                {
                    Console.WriteLine($"[oiaic-tinadec-harness] Seat token revoked / contest ended: {ex.Message}");
                    return;
                }

                var textAccumulator = new List<string>();
                if (wireRes.Result is { ValueKind: JsonValueKind.Object } resObj &&
                    resObj.TryGetProperty("content", out var contentArr) &&
                    contentArr.ValueKind == JsonValueKind.Array)
                {
                    foreach (var blk in contentArr.EnumerateArray())
                    {
                        var type = blk.TryGetProperty("type", out var tp) ? tp.GetString() : "text";
                        if (type == "text" && blk.TryGetProperty("text", out var tx) && tx.GetString() is { } s)
                        {
                            textAccumulator.Add(s);
                        }
                        else if (type == "image" &&
                                 blk.TryGetProperty("data", out var dt) && dt.GetString() is { } b64 &&
                                 blk.TryGetProperty("mimeType", out var mm) && mm.GetString() is { } mime)
                        {
                            var bytes = Convert.FromBase64String(b64);
                            textAccumulator.Add($"[Visual output attached: {call.Name} ({mime})]");
                            // Follow TinadecCore ExecutionAgent's visual-output pattern: attach
                            // screenshot bytes in a paired user multimodal message.
                            visualInjections.Add(new ChatMessage(ChatRole.User, [
                                new TextContent($"[Screenshot from {call.Name}]"),
                                new DataContent(bytes, mime),
                            ]));
                        }
                    }
                }
                else if (!string.IsNullOrEmpty(wireRes.Error))
                {
                    textAccumulator.Add(wireRes.Error);
                }

                toolResultContents.Add(new FunctionResultContent(
                    call.CallId,
                    string.Join("\n", textAccumulator)));

                if (string.Equals(call.Name, "suspend", StringComparison.Ordinal) && wireRes.IsSuccess)
                {
                    suspended = true;
                }
            }

            messages.Add(new ChatMessage(ChatRole.Tool, toolResultContents));
            messages.AddRange(visualInjections);

            if (suspended)
            {
                Console.WriteLine("[oiaic-tinadec-harness] Contestant called suspend; exiting cleanly.");
                break;
            }
        }
    }
}
