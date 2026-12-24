using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using TinadecCore.Abstractions.Ports;
using TinadecCore.Contracts.Dtos;

namespace Oiaic.Harnesses.TinadecCore;

/// <summary>
/// 1-to-1 TinadecCore <see cref="IToolProvider"/> adapter exposing strictly the
/// 12 OIAIC contest tools from the remote MCP gateway, with a canonical SHA-256
/// frozen manifest hash matching TinadecCore's governed tool-plane contract.
/// Zero host filesystem, shell, git, or spawn tools exist in this manifest.
/// </summary>
public sealed class OiaicToolProvider(OiaicMcpClient mcpClient) : IToolProvider
{
    private ToolManifestDto? _frozenManifest;

    public async Task<ToolManifestDto> EnsureStartedAsync(
        string workspaceRoot,
        CancellationToken cancellationToken = default)
    {
        if (_frozenManifest is not null)
            return _frozenManifest;

        await mcpClient.InitializeAsync(cancellationToken).ConfigureAwait(false);
        var specs = await mcpClient.ListToolsAsync(cancellationToken).ConfigureAwait(false);

        var entries = specs
            .OrderBy(s => s.Name, StringComparer.Ordinal)
            .Select(s => new ToolManifestEntryDto
            {
                Id = s.Name,
                Description = s.Description,
                RequiresApproval = false,
                InputSchema = s.InputSchema,
                Risk = "low",
                MutatesWorkspace = false,
                RetrySafety = s.Name is "look" or "wait" ? "safe" : "unsafe",
            })
            .ToArray();

        var canonical = JsonSerializer.Serialize(entries.Select(e => new
        {
            e.Id,
            e.Description,
            InputSchema = e.InputSchema.GetRawText(),
        }));
        var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(canonical)));

        _frozenManifest = new ToolManifestDto
        {
            ProtocolVersion = 2,
            ManifestHash = hash,
            Tools = entries,
        };
        return _frozenManifest;
    }

    public Task<ToolManifestDto> GetManifestAsync(
        string workspaceRoot,
        CancellationToken cancellationToken = default) =>
        EnsureStartedAsync(workspaceRoot, cancellationToken);

    public async Task<ToolWireResponseDto> CallAsync(
        string workspaceRoot,
        ToolWireRequestDto request,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default)
    {
        if (_frozenManifest is null)
        {
            await EnsureStartedAsync(workspaceRoot, cancellationToken).ConfigureAwait(false);
        }

        if (_frozenManifest!.Tools.All(t => !string.Equals(t.Id, request.ToolId, StringComparison.Ordinal)))
        {
            return new ToolWireResponseDto
            {
                CallId = request.ToolCallId,
                IsSuccess = false,
                Error = $"Tool '{request.ToolId}' is not in the frozen OIAIC manifest.",
            };
        }

        using var linked = timeout is { } ts
            ? CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
            : null;
        if (linked is not null && timeout is { } dur)
        {
            linked.CancelAfter(dur);
        }

        var ct = linked?.Token ?? cancellationToken;
        var reply = await mcpClient.CallToolAsync(request.ToolId, request.Params, ct).ConfigureAwait(false);

        var serialized = JsonSerializer.SerializeToElement(new
        {
            content = reply.Content.Select(b => new
            {
                type = b.Type,
                text = b.Text,
                data = b.Data,
                mimeType = b.MimeType,
            }),
        });

        return new ToolWireResponseDto
        {
            CallId = request.ToolCallId,
            IsSuccess = !reply.IsError,
            Result = serialized,
            Error = reply.IsError
                ? string.Join("\n", reply.Content.Where(c => c.Text is not null).Select(c => c.Text))
                : null,
        };
    }

    public Task ShutdownAsync(CancellationToken cancellationToken = default)
    {
        mcpClient.Dispose();
        return Task.CompletedTask;
    }
}
