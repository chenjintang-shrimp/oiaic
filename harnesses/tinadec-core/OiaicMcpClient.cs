using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Oiaic.Harnesses.TinadecCore;

public sealed class OiaicUnauthorizedException(string message) : Exception(message);

public sealed class OiaicForbiddenClientException(string message) : Exception(message);

public sealed record McpToolSpec(string Name, string Description, JsonElement InputSchema);

public sealed record McpContentBlock(string Type, string? Text, string? Data, string? MimeType);

public sealed record McpToolCallReply(IReadOnlyList<McpContentBlock> Content, bool IsError);

/// <summary>
/// Stateless Streamable HTTP MCP client tailored 1-to-1 for OIAIC seats.
/// Performs the challenge-response HMAC attestation required by
/// <c>clientLock: "tinadec-core"</c> seats and propagates <c>Mcp-Session-Id</c>
/// on every subsequent JSON-RPC call and live trace push.
/// </summary>
public sealed class OiaicMcpClient : IDisposable
{
    public const string ClientName = "oiaic-tinadec-core-harness";
    public const string ClientVersion = "0.1.0";
    public const string ProtocolVersion = "2025-03-26";

    private readonly HttpClient _http;
    private readonly string _mcpUrl;
    private readonly string _contestantId;
    private readonly string _seatToken;
    private readonly string? _harnessSecret;
    private readonly bool _ownsHttpClient;
    private string? _sessionId;
    private long _rpcId;

    public OiaicMcpClient(
        string mcpUrl,
        string seatToken,
        string? harnessSecret = null,
        HttpClient? httpClient = null)
    {
        _mcpUrl = mcpUrl.TrimEnd('/');
        _seatToken = seatToken;
        _harnessSecret = string.IsNullOrWhiteSpace(harnessSecret) ? null : harnessSecret.Trim();
        _ownsHttpClient = httpClient is null;
        _http = httpClient ?? new HttpClient { Timeout = TimeSpan.FromMinutes(6) };

        var uri = new Uri(_mcpUrl);
        var lastSeg = uri.Segments.LastOrDefault()?.Trim('/') ?? string.Empty;
        _contestantId = Uri.UnescapeDataString(lastSeg);
    }

    public string ContestantId => _contestantId;
    public string? SessionId => _sessionId;

    public static string ComputeAttestationSignature(
        string harnessSecret,
        string contestantId,
        string clientName,
        string nonce,
        long timestampMs,
        string protocolVersion)
    {
        var payload = $"{contestantId}\n{clientName}\n{nonce}\n{timestampMs}\n{protocolVersion}";
        using var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(harnessSecret));
        var hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(payload));
        return Convert.ToHexStringLower(hash);
    }

    public async Task InitializeAsync(CancellationToken cancellationToken = default)
    {
        object? meta = null;

        if (_harnessSecret is not null)
        {
            var challenge = await PostJsonAsync($"{_mcpUrl}/challenge", new { }, cancellationToken)
                .ConfigureAwait(false);
            var nonce = challenge.Root.GetProperty("nonce").GetString()
                ?? throw new InvalidOperationException("OIAIC challenge response missing nonce.");
            var ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var sig = ComputeAttestationSignature(
                _harnessSecret,
                _contestantId,
                ClientName,
                nonce,
                ts,
                ProtocolVersion);

            meta = new
            {
                oiaicAttestation = new
                {
                    nonce,
                    timestamp = ts,
                    signature = sig,
                },
            };
        }

        var initParams = meta is null
            ? (object)new
            {
                protocolVersion = ProtocolVersion,
                capabilities = new { },
                clientInfo = new { name = ClientName, version = ClientVersion },
            }
            : new
            {
                protocolVersion = ProtocolVersion,
                capabilities = new { },
                clientInfo = new { name = ClientName, version = ClientVersion },
                _meta = meta,
            };

        var id = Interlocked.Increment(ref _rpcId);
        var reply = await PostJsonAsync(
            _mcpUrl,
            new { jsonrpc = "2.0", id, method = "initialize", @params = initParams },
            cancellationToken).ConfigureAwait(false);

        EnsureNoRpcError(reply.Root);
        if (reply.SessionId is not null)
        {
            _sessionId = reply.SessionId;
        }

        // Standard MCP lifecycle notification.
        await PostNotificationAsync(
            _mcpUrl,
            new { jsonrpc = "2.0", method = "notifications/initialized" },
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<McpToolSpec>> ListToolsAsync(CancellationToken cancellationToken = default)
    {
        var id = Interlocked.Increment(ref _rpcId);
        var reply = await PostJsonAsync(
            _mcpUrl,
            new { jsonrpc = "2.0", id, method = "tools/list", @params = new { } },
            cancellationToken).ConfigureAwait(false);

        EnsureNoRpcError(reply.Root);
        var toolsElem = reply.Root.GetProperty("result").GetProperty("tools");
        var list = new List<McpToolSpec>();
        foreach (var item in toolsElem.EnumerateArray())
        {
            var name = item.GetProperty("name").GetString() ?? string.Empty;
            var desc = item.TryGetProperty("description", out var d) ? d.GetString() ?? string.Empty : string.Empty;
            var schema = item.TryGetProperty("inputSchema", out var s)
                ? s.Clone()
                : JsonDocument.Parse("{\"type\":\"object\",\"additionalProperties\":true}").RootElement.Clone();
            list.Add(new McpToolSpec(name, desc, schema));
        }
        return list;
    }

    public async Task<McpToolCallReply> CallToolAsync(
        string name,
        JsonElement? arguments,
        CancellationToken cancellationToken = default)
    {
        var id = Interlocked.Increment(ref _rpcId);
        object argsObj = arguments is { ValueKind: JsonValueKind.Object } el
            ? el
            : JsonDocument.Parse("{}").RootElement;

        var reply = await PostJsonAsync(
            _mcpUrl,
            new
            {
                jsonrpc = "2.0",
                id,
                method = "tools/call",
                @params = new { name, arguments = argsObj },
            },
            cancellationToken).ConfigureAwait(false);

        EnsureNoRpcError(reply.Root);
        var result = reply.Root.GetProperty("result");
        var isError = result.TryGetProperty("isError", out var errProp) && errProp.ValueKind == JsonValueKind.True;
        var blocks = new List<McpContentBlock>();

        if (result.TryGetProperty("content", out var contentArr) && contentArr.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in contentArr.EnumerateArray())
            {
                var type = item.TryGetProperty("type", out var t) ? t.GetString() ?? "text" : "text";
                var text = item.TryGetProperty("text", out var tx) ? tx.GetString() : null;
                var data = item.TryGetProperty("data", out var dt) ? dt.GetString() : null;
                var mime = item.TryGetProperty("mimeType", out var mm) ? mm.GetString() : null;
                blocks.Add(new McpContentBlock(type, text, data, mime));
            }
        }

        return new McpToolCallReply(blocks, isError);
    }

    public async Task PushTraceAsync(
        string? thinking,
        string? text,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrEmpty(thinking) && string.IsNullOrEmpty(text))
            return;

        try
        {
            using var req = CreateRequest(
                HttpMethod.Post,
                $"{_mcpUrl}/trace",
                new { thinking, text });
            using var _ = await _http.SendAsync(req, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            // Live trace forwarding is best-effort and must never interrupt contest execution.
        }
    }

    private HttpRequestMessage CreateRequest(HttpMethod method, string url, object body)
    {
        var json = JsonSerializer.Serialize(body);
        var req = new HttpRequestMessage(method, url)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _seatToken);
        if (_sessionId is not null)
        {
            req.Headers.TryAddWithoutValidation("mcp-session-id", _sessionId);
        }
        return req;
    }

    private async Task PostNotificationAsync(string url, object body, CancellationToken cancellationToken)
    {
        using var req = CreateRequest(HttpMethod.Post, url, body);
        using var resp = await _http.SendAsync(req, cancellationToken).ConfigureAwait(false);
        if (resp.StatusCode == HttpStatusCode.Unauthorized)
            throw new OiaicUnauthorizedException("Seat token rejected or revoked.");
        if (resp.StatusCode == HttpStatusCode.Forbidden)
            throw new OiaicForbiddenClientException("Client forbidden by OIAIC seat gateway.");
        resp.EnsureSuccessStatusCode();
    }

    private async Task<(JsonElement Root, string? SessionId)> PostJsonAsync(
        string url,
        object body,
        CancellationToken cancellationToken)
    {
        using var req = CreateRequest(HttpMethod.Post, url, body);
        using var resp = await _http.SendAsync(req, cancellationToken).ConfigureAwait(false);
        var text = await resp.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);

        if (resp.StatusCode == HttpStatusCode.Unauthorized)
            throw new OiaicUnauthorizedException(text);
        if (resp.StatusCode == HttpStatusCode.Forbidden)
            throw new OiaicForbiddenClientException(text);

        string? sessId = null;
        if (resp.Headers.TryGetValues("mcp-session-id", out var vals))
        {
            sessId = vals.FirstOrDefault();
        }

        if (string.IsNullOrWhiteSpace(text))
            throw new InvalidOperationException($"Empty response from {url} (HTTP {(int)resp.StatusCode}).");

        using var doc = JsonDocument.Parse(text);
        if (!resp.IsSuccessStatusCode)
        {
            EnsureNoRpcError(doc.RootElement);
            throw new HttpRequestException($"HTTP {(int)resp.StatusCode}: {text}");
        }

        return (doc.RootElement.Clone(), sessId);
    }

    private static void EnsureNoRpcError(JsonElement root)
    {
        if (!root.TryGetProperty("error", out var err) || err.ValueKind != JsonValueKind.Object)
            return;

        var code = err.TryGetProperty("code", out var c) ? c.GetInt32() : -1;
        var msg = err.TryGetProperty("message", out var m) ? m.GetString() ?? "MCP error" : "MCP error";
        if (code == -32001) throw new OiaicUnauthorizedException(msg);
        if (code == -32003) throw new OiaicForbiddenClientException(msg);
        throw new InvalidOperationException($"MCP error ({code}): {msg}");
    }

    public void Dispose()
    {
        if (_ownsHttpClient)
            _http.Dispose();
    }
}
