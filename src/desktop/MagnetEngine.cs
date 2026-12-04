using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

public sealed class MagnetTask
{
    public string Id, PreviousId, Name, State, Error, Directory, Protocol, Source;
    public string[] FilePaths;
    public long TotalBytes, CompletedBytes, DownloadRate;
    public int Connections;
}

public sealed class TransferOptions
{
    public string FileName, Referer, UserName, Password, Proxy, Checksum;
    public bool Queued;
    public int Connections;
}

public sealed class TransferDetails
{
    public string Id, Bitfield;
    public int PieceCount;
    public long PieceLength;
    public readonly List<TransferConnection> Connections = new List<TransferConnection>();
}

public sealed class TransferConnection
{
    public string Label;
    public long DownloadRate;
}

public sealed class MagnetEngine : IDisposable
{
    private const int CompletedHistoryLimit = 500;
    private static readonly string[] StatusKeys =
    {
        "gid", "status", "totalLength", "completedLength", "downloadSpeed", "infoHash",
        "connections", "errorMessage", "errorCode", "followedBy", "following", "dir", "bittorrent", "files"
    };
    private static readonly string[] DetailKeys =
    {
        "gid", "status", "connections", "followedBy", "infoHash", "bitfield", "numPieces", "pieceLength"
    };
    private readonly string dataDirectory;
    private readonly string sessionFile;
    private readonly string historyFile;
    private readonly Func<Task<string>> resolveBinary;
    private readonly SemaphoreSlim operations = new SemaphoreSlim(1, 1);
    private readonly object lifecycle = new object();
    private readonly Dictionary<string, DownloadRequest> requests = new Dictionary<string, DownloadRequest>(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, DownloadRequest> magnets = new Dictionary<string, DownloadRequest>(StringComparer.OrdinalIgnoreCase);
    private readonly List<MagnetTask> history = new List<MagnetTask>();
    private int maxActive = 3;
    private int downloadLimit;
    private int uploadLimit;
    private readonly HttpClient client = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromSeconds(4),
        MaxResponseContentBufferSize = 32 * 1024 * 1024
    };
    private Process process;
    private Uri endpoint;
    private string secret;
    private volatile bool disposed;

    public MagnetEngine(string dataDirectory, Func<Task<string>> resolveBinary)
    {
        if (resolveBinary == null) throw new ArgumentNullException("resolveBinary");
        this.dataDirectory = Path.GetFullPath(dataDirectory);
        this.sessionFile = Path.Combine(this.dataDirectory, "magnet.session");
        this.historyFile = Path.Combine(this.dataDirectory, "download-history.json");
        this.resolveBinary = resolveBinary;
        ReadHistory();
    }

    public Task<string> AddAsync(string magnet, string directory)
    {
        if (magnet == null || !magnet.Trim().StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("请输入有效的 magnet:? 磁力链接。", "magnet");
        return AddUriAsync(magnet, directory, null);
    }

    public Task<string> AddUriAsync(string link, string directory, TransferOptions options)
    {
        link = (link ?? "").Trim();
        string protocol;
        string hash = "";
        string name;
        if (link.StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase))
        {
            hash = GetMagnetHash(link);
            name = ReadMagnetParameter(link, "dn");
            if (String.IsNullOrWhiteSpace(name)) name = "磁力任务 " + hash.Substring(0, 8);
            protocol = "BT";
        }
        else
        {
            Uri url;
            if (!TryTransferUri(link, out url))
                throw new ArgumentException("请输入有效的 HTTP、HTTPS、FTP 或磁力链接。", "link");
            protocol = url.Scheme.ToUpperInvariant();
            name = Uri.UnescapeDataString(url.Segments.LastOrDefault() ?? "").TrimEnd('/');
            if (String.IsNullOrWhiteSpace(name)) name = url.Host;
        }
        string folder = Path.GetFullPath(directory);
        var request = new DownloadRequest
        {
            Source = link, Protocol = protocol, Name = name, InfoHash = hash,
            Directory = folder, Options = BuildOptions(folder, protocol, options)
        };
        return WithEngineAsync(() => SubmitAsync(request, true));
    }

    public Task<string> AddTorrentAsync(string path, string directory, TransferOptions options)
    {
        string torrent = Path.GetFullPath(path);
        string folder = Path.GetFullPath(directory);
        if (!String.Equals(Path.GetExtension(torrent), ".torrent", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("请选择 .torrent 文件。", "path");
        var request = new DownloadRequest
        {
            Source = torrent, Protocol = "BT", Name = Path.GetFileNameWithoutExtension(torrent), Torrent = true,
            Directory = folder, Options = BuildOptions(folder, "BT", options)
        };
        return WithEngineAsync(() => SubmitAsync(request, false));
    }

    private async Task<string> WithEngineAsync(Func<Task<string>> action)
    {
        await operations.WaitAsync().ConfigureAwait(false);
        try
        {
            await EnsureStartedAsync().ConfigureAwait(false);
            return await action().ConfigureAwait(false);
        }
        finally
        {
            operations.Release();
        }
    }

    private async Task<string> SubmitAsync(DownloadRequest request, bool checkDuplicates)
    {
        if (checkDuplicates && !String.IsNullOrEmpty(request.InfoHash))
        {
            foreach (var active in await SnapshotAsync(false).ConfigureAwait(false))
            {
                if (String.Equals(ReadString(active, "infoHash"), request.InfoHash, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("这个磁力资源已经在下载列表中。");
            }
        }
        Directory.CreateDirectory(request.Directory);
        object added;
        if (request.Torrent)
        {
            byte[] metadata;
            using (var stream = File.OpenRead(request.Source))
            {
                if (stream.Length <= 0 || stream.Length > 8 * 1024 * 1024)
                    throw new ArgumentException("种子文件为空或超过 8 MB。");
                using (var buffer = new MemoryStream((int)stream.Length))
                {
                    await stream.CopyToAsync(buffer).ConfigureAwait(false);
                    metadata = buffer.ToArray();
                }
            }
            added = await RpcAsync("aria2.addTorrent", Convert.ToBase64String(metadata),
                new string[0], request.Options).ConfigureAwait(false);
            // aria2 caches metadata locally so the engine can restore the torrent after a restart.
            string cached;
            using (var sha = SHA1.Create())
                cached = BitConverter.ToString(sha.ComputeHash(metadata)).Replace("-", "").ToLowerInvariant();
            cached = Path.Combine(request.Directory, cached + ".torrent");
            if (File.Exists(cached)) request.Source = cached;
        }
        else
        {
            added = await RpcAsync("aria2.addUri", new[] { request.Source }, request.Options).ConfigureAwait(false);
        }
        string gid = Convert.ToString(added, CultureInfo.InvariantCulture);
        if (!IsGid(gid)) throw new InvalidOperationException("下载引擎没有返回有效的任务编号。");
        requests[gid] = request;
        if (!String.IsNullOrEmpty(request.InfoHash)) magnets[request.InfoHash] = request;
        await SaveSessionAsync().ConfigureAwait(false);
        return gid;
    }

    private static bool TryTransferUri(string value, out Uri uri)
    {
        uri = null;
        return value != null && value.Length <= 24000 && !value.Any(Char.IsControl) &&
            Uri.TryCreate(value, UriKind.Absolute, out uri) && uri.Host.Length != 0 && uri.UserInfo.Length == 0 &&
            (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeFtp);
    }

    private static void CheckOption(string value, string property)
    {
        if (value != null && value.Any(Char.IsControl))
            throw new ArgumentException(property + "不能含换行或控制字符。");
    }

    private static Dictionary<string, string> BuildOptions(string folder, string protocol, TransferOptions transfer)
    {
        var result = new Dictionary<string, string> { { "dir", folder } };
        if (transfer == null) return result;
        if (transfer.Queued) result["pause"] = "true";
        if (!String.IsNullOrWhiteSpace(transfer.Proxy))
        {
            CheckOption(transfer.Proxy, "代理地址");
            string proxy = transfer.Proxy.Trim();
            Uri address;
            if (!Uri.TryCreate(proxy, UriKind.Absolute, out address) || address.Scheme != Uri.UriSchemeHttp ||
                String.IsNullOrEmpty(address.Host))
                throw new ArgumentException("代理地址需要为 HTTP URL。");
            result["all-proxy"] = proxy;
        }
        if (protocol == "BT") return result;
        if (transfer.Connections > 0)
        {
            int connections = Math.Min(16, transfer.Connections);
            result["split"] = connections.ToString(CultureInfo.InvariantCulture);
            result["max-connection-per-server"] = result["split"];
            result["min-split-size"] = "1M";
        }
        string file = (transfer.FileName ?? "").Trim();
        if (file.Length != 0)
        {
            if (file.Length > 240 || file != Path.GetFileName(file) ||
                file.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || file.EndsWith(".", StringComparison.Ordinal) ||
                Regex.IsMatch(file, @"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", RegexOptions.IgnoreCase))
                throw new ArgumentException("请输入不含路径或保留字符的文件名。");
            result["out"] = file;
        }
        if (!String.IsNullOrWhiteSpace(transfer.Referer))
        {
            Uri origin;
            if (!TryTransferUri(transfer.Referer, out origin) || origin.Scheme == Uri.UriSchemeFtp)
                throw new ArgumentException("来源页面需要为 HTTP 或 HTTPS URL。");
            result["referer"] = new UriBuilder(origin) { Fragment = "" }.Uri.AbsoluteUri;
        }
        if (!String.IsNullOrWhiteSpace(transfer.Checksum))
        {
            string checksum = Regex.Replace(transfer.Checksum.Trim(), @"^sha-?256[=:]\s*", "", RegexOptions.IgnoreCase);
            if (!Regex.IsMatch(checksum, @"\A[0-9a-f]{64}\z", RegexOptions.IgnoreCase))
                throw new ArgumentException("SHA-256 校验值需要 64 位十六进制字符。");
            result["checksum"] = "sha-256=" + checksum;
        }
        if (!String.IsNullOrEmpty(transfer.UserName))
        {
            CheckOption(transfer.UserName, "用户名");
            CheckOption(transfer.Password, "密码");
            string prefix = protocol == "FTP" ? "ftp-" : "http-";
            result[prefix + "user"] = transfer.UserName;
            result[prefix + "passwd"] = transfer.Password ?? "";
            if (prefix == "http-") result["http-auth-challenge"] = "true";
        }
        return result;
    }

    public async Task<List<MagnetTask>> ListAsync()
    {
        await operations.WaitAsync().ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            if (!HasEngineState()) return new List<MagnetTask>(history);
            await EnsureStartedAsync().ConfigureAwait(false);
            return await ReadTasksAsync().ConfigureAwait(false);
        }
        finally
        {
            operations.Release();
        }
    }

    public async Task<TransferDetails> GetTransferDetailsAsync(string id)
    {
        RequireGid(id);
        var details = new TransferDetails { Id = id, Bitfield = "" };
        await operations.WaitAsync().ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            if (!ProcessIsRunning(process)) return details;
            using (var deadline = new CancellationTokenSource(1000))
            {
                try
                {
                    var row = await TellStatusAsync(id, DetailKeys, deadline.Token).ConfigureAwait(false);
                    var gid = ReadString(row, "gid");
                    if (!IsGid(gid)) return details;
                    details.Id = gid;
                    details.Bitfield = ReadString(row, "bitfield");
                    details.PieceCount = (int)Math.Min(Int32.MaxValue, ReadNumber(row, "numPieces"));
                    details.PieceLength = ReadNumber(row, "pieceLength");
                    if (ReadString(row, "status") != "active" || ReadNumber(row, "connections") == 0)
                        return details;

                    bool bitTorrent = ReadString(row, "infoHash").Length != 0;
                    string method = bitTorrent ? "aria2.getPeers" : "aria2.getServers";
                    var response = await RpcAsync(deadline.Token, method, gid).ConfigureAwait(false);
                    details.Connections.AddRange(ReadTransferConnections(response, bitTorrent));
                }
                // A finished task may have aged out of aria2, or a connection may end
                // between the status snapshot and the optional connection request.
                catch (MagnetRpcException) { }
                catch (HttpRequestException) { }
                catch (OperationCanceledException) { }
            }
            return details;
        }
        finally { operations.Release(); }
    }

    private static IEnumerable<TransferConnection> ReadTransferConnections(object response, bool bitTorrent)
    {
        var groups = (response as object[] ?? new object[0]).OfType<Dictionary<string, object>>();
        var rows = bitTorrent ? groups : groups.SelectMany(group => ReadArray(group, "servers"))
            .OfType<Dictionary<string, object>>();
        foreach (var row in rows)
        {
            string label;
            if (bitTorrent)
            {
                IPAddress address;
                if (!IPAddress.TryParse(ReadString(row, "ip"), out address)) continue;
                long port = ReadNumber(row, "port");
                label = address.ToString();
                if (port > 0 && port <= UInt16.MaxValue)
                    label = new IPEndPoint(address, (int)port).ToString();
            }
            else
            {
                Uri uri;
                if (!TryTransferUri(ReadString(row, "currentUri"), out uri) &&
                    !TryTransferUri(ReadString(row, "uri"), out uri)) continue;
                label = uri.Host;
            }
            yield return new TransferConnection { Label = label, DownloadRate = ReadNumber(row, "downloadSpeed") };
        }
    }

    private async Task<List<MagnetTask>> ReadTasksAsync()
    {
        var statuses = await SnapshotAsync(true).ConfigureAwait(false);
        var tasks = new List<MagnetTask>();
        foreach (var row in statuses)
        {
            var gid = ReadString(row, "gid");
            var state = ReadString(row, "status");
            if (!IsGid(gid) || state == "removed" || ReadArray(row, "followedBy").Length != 0)
                continue;
            var request = FindRequest(row);
            string source = request == null ? ReadTaskSource(row) : request.Torrent ? "" : request.Source;
            string protocol = ReadTaskProtocol(row, source);
            if (protocol.Length == 0 && request != null) protocol = request.Protocol;
            var firstFile = ReadArray(row, "files").Select(AsObject).FirstOrDefault();
            var name = ReadString(ReadObject(ReadObject(row, "bittorrent"), "info"), "name");
            if (String.IsNullOrWhiteSpace(name) && protocol != "BT")
            {
                try { name = Path.GetFileName(ReadString(firstFile, "path")); }
                catch (ArgumentException) { }
            }
            if (String.IsNullOrWhiteSpace(name) && request != null)
                name = request.Options.ContainsKey("out") ? request.Options["out"] : request.Name;
            if (String.IsNullOrWhiteSpace(name))
                name = (protocol == "BT" ? "磁力任务 " : "下载任务 ") + gid.Substring(0, 8);
            tasks.Add(new MagnetTask
            {
                Id = gid,
                PreviousId = ReadString(row, "following"),
                Name = name,
                State = state,
                Error = ReadString(row, "errorMessage"),
                Directory = ReadString(row, "dir"),
                Protocol = protocol,
                Source = source,
                FilePaths = ReadArray(row, "files").Select(AsObject)
                    .Where(file => ReadString(file, "selected") != "false")
                    .Select(file => ReadString(file, "path")).Where(Path.IsPathRooted).ToArray(),
                TotalBytes = ReadNumber(row, "totalLength"),
                CompletedBytes = ReadNumber(row, "completedLength"),
                DownloadRate = ReadNumber(row, "downloadSpeed"),
                Connections = (int)Math.Min(Int32.MaxValue, ReadNumber(row, "connections"))
            });
        }
        var allSaved = new HashSet<string>(history.Select(item => item.Id), StringComparer.OrdinalIgnoreCase);
        bool historyChanged = false;
        foreach (var item in tasks.Where(item => item.State == "complete").Reverse().Take(CompletedHistoryLimit).Reverse())
        {
            if (!allSaved.Add(item.Id)) continue;
            history.Add(item);
            historyChanged = true;
        }
        if (historyChanged)
        {
            TrimHistory();
            WriteHistory();
        }
        var live = new HashSet<string>(tasks.Select(item => item.Id), StringComparer.OrdinalIgnoreCase);
        tasks.AddRange(history.Where(item => !live.Contains(item.Id)));
        return tasks;
    }

    private DownloadRequest FindRequest(Dictionary<string, object> row)
    {
        DownloadRequest request;
        requests.TryGetValue(ReadString(row, "gid"), out request);
        if (request == null) requests.TryGetValue(ReadString(row, "following"), out request);
        if (request == null) magnets.TryGetValue(ReadString(row, "infoHash"), out request);
        return request;
    }

    private static string ReadTaskSource(Dictionary<string, object> row)
    {
        // Torrent file URLs can be web seeds rather than the original source.
        bool torrent = ReadString(row, "infoHash").Length != 0 || ReadObject(row, "bittorrent") != null;
        foreach (var file in ReadArray(row, "files").Select(AsObject))
        {
            foreach (var address in ReadArray(file, "uris").Select(AsObject))
            {
                string source = ReadString(address, "uri");
                if (source.StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase)) return source;
                Uri parsed;
                if (!torrent && TryTransferUri(source, out parsed)) return source;
            }
        }
        return "";
    }

    private static string ReadTaskProtocol(Dictionary<string, object> row, string source)
    {
        if (source.StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase) ||
            ReadString(row, "infoHash").Length != 0 || ReadObject(row, "bittorrent") != null) return "BT";
        Uri uri;
        return TryTransferUri(source, out uri) ? uri.Scheme.ToUpperInvariant() : "";
    }

    public Task<string> RetryAsync(string id)
    {
        RequireGid(id);
        return WithEngineAsync(async () =>
        {
            var row = await TellStatusAsync(id).ConfigureAwait(false);
            if (ReadString(row, "status") != "error")
                throw new InvalidOperationException("只能重试失败的下载任务。");
            var request = FindRequest(row);
            if (request == null)
            {
                string source = ReadTaskSource(row);
                string version = ReadTaskProtocol(row, source);
                string directory = ReadString(row, "dir");
                if (source.Length == 0 || directory.Length == 0)
                    throw new InvalidOperationException("无法恢复此任务的地址。请使用原链接或种子文件重新添加。");
                var previous = AsObject(await RpcAsync("aria2.getOption", id).ConfigureAwait(false));
                var restored = BuildOptions(directory, version, null);
                foreach (var key in new[] { "out", "referer", "http-user", "http-passwd", "http-auth-challenge",
                    "ftp-user", "ftp-passwd", "all-proxy", "checksum", "split", "max-connection-per-server", "min-split-size" })
                {
                    string value = ReadString(previous, key);
                    if (value.Length != 0) restored[key] = value;
                }
                request = new DownloadRequest
                {
                    Source = source, Protocol = version, Directory = directory, Options = restored,
                    InfoHash = version == "BT" ? GetMagnetHash(source) : ""
                };
            }
            var options = new Dictionary<string, string>(request.Options);
            options.Remove("pause");
            var retry = new DownloadRequest
            {
                Source = request.Source, Protocol = request.Protocol, Name = request.Name, Options = options,
                InfoHash = request.InfoHash, Directory = request.Directory, Torrent = request.Torrent
            };
            string newId = await SubmitAsync(retry, false).ConfigureAwait(false);
            try { await RpcAsync("aria2.removeDownloadResult", ReadString(row, "gid")).ConfigureAwait(false); }
            catch (MagnetRpcException) { }
            requests.Remove(id);
            await SaveSessionAsync().ConfigureAwait(false);
            return newId;
        });
    }

    public async Task<bool> HasCompletedSourceAsync(string source)
    {
        string key = SourceKey(source);
        if (key.Length == 0) return false;
        await operations.WaitAsync().ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            return history.Any(item => SourceKey(item.Source) == key);
        }
        finally { operations.Release(); }
    }

    private static string SourceKey(string source)
    {
        Uri uri;
        if (!Uri.TryCreate(source, UriKind.Absolute, out uri)) return "";
        if (uri.Scheme == "magnet") return uri.AbsoluteUri;
        return uri.GetComponents(UriComponents.HttpRequestUrl, UriFormat.UriEscaped);
    }

    public Task<string> RedownloadAsync(string id)
    {
        RequireGid(id);
        return WithEngineAsync(async () =>
        {
            Dictionary<string, object> row;
            try { row = await TellStatusAsync(id).ConfigureAwait(false); }
            catch (MagnetRpcException) { row = null; }
            var saved = history.FirstOrDefault(item => item.Id == id);
            string state = row == null ? (saved == null ? "" : saved.State) : ReadString(row, "status");
            if (state != "complete" && state != "error")
                throw new InvalidOperationException("请右键选择已完成或失败的任务。");
            var original = row == null ? null : FindRequest(row);
            string source = original != null ? original.Source : row != null ? ReadTaskSource(row) : saved.Source;
            string directory = row == null ? saved.Directory : ReadString(row, "dir");
            string protocol = row == null ? saved.Protocol : ReadTaskProtocol(row, source ?? "");
            Uri parsed;
            if (String.IsNullOrEmpty(directory) || String.IsNullOrEmpty(source) ||
                (original == null && !TryTransferUri(source, out parsed) &&
                    !source.StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase)))
                throw new InvalidOperationException("原始下载地址不可用，请使用原链接或种子文件重新添加。");
            if (original != null) protocol = original.Protocol;
            var options = original == null ? BuildOptions(directory, protocol, null) :
                new Dictionary<string, string>(original.Options);
            if (original == null && row != null)
            {
                var previous = AsObject(await RpcAsync("aria2.getOption", id).ConfigureAwait(false));
                foreach (var key in new[] { "out", "referer", "http-user", "http-passwd", "http-auth-challenge",
                    "ftp-user", "ftp-passwd", "all-proxy", "checksum", "split", "max-connection-per-server", "min-split-size" })
                {
                    string value = ReadString(previous, key);
                    if (value.Length != 0) options[key] = value;
                }
            }
            if (protocol == "BT")
            {
                directory = Path.Combine(directory, "LinkPort-" + Guid.NewGuid().ToString("N").Substring(0, 8));
                options["dir"] = directory;
            }
            options.Remove("pause");
            options["continue"] = "false";
            options["allow-overwrite"] = "false";
            options["auto-file-renaming"] = "true";
            return await SubmitAsync(new DownloadRequest {
                Source = source, Directory = directory, Options = options, Protocol = protocol,
                Name = original == null ? (saved == null ? "" : saved.Name) : original.Name,
                Torrent = original != null && original.Torrent,
                InfoHash = protocol == "BT" ? GetMagnetHash(source) : ""
            }, true).ConfigureAwait(false);
        });
    }

    public async Task SetLimitsAsync(int active, int downloadKilobytes, int uploadKilobytes)
    {
        if (active < 1 || active > 64 || downloadKilobytes < 0 || uploadKilobytes < 0)
            throw new ArgumentOutOfRangeException("active", "并发任务数需要在 1 到 64 之间，速度上限不能小于 0。");
        await operations.WaitAsync().ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            var limits = LimitOptions(active, downloadKilobytes, uploadKilobytes);
            if (ProcessIsRunning(process))
                await RpcAsync("aria2.changeGlobalOption", limits).ConfigureAwait(false);
            maxActive = active;
            downloadLimit = downloadKilobytes;
            uploadLimit = uploadKilobytes;
        }
        finally { operations.Release(); }
    }

    private static Dictionary<string, string> LimitOptions(int active, int down, int up)
    {
        return new Dictionary<string, string>
        {
            { "max-concurrent-downloads", active.ToString(CultureInfo.InvariantCulture) },
            { "max-overall-download-limit", down.ToString(CultureInfo.InvariantCulture) + "K" },
            { "max-overall-upload-limit", up.ToString(CultureInfo.InvariantCulture) + "K" }
        };
    }

    public Task PauseAllAsync() { return ChangeAllAsync("aria2.forcePauseAll"); }
    public Task ResumeAllAsync() { return ChangeAllAsync("aria2.unpauseAll"); }

    private async Task ChangeAllAsync(string method)
    {
        await operations.WaitAsync().ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            if (!HasEngineState()) return;
            await EnsureStartedAsync().ConfigureAwait(false);
            await RpcAsync(method).ConfigureAwait(false);
            await SaveSessionAsync().ConfigureAwait(false);
        }
        finally { operations.Release(); }
    }

    private bool HasEngineState()
    {
        return ProcessIsRunning(process) || (File.Exists(sessionFile) && new FileInfo(sessionFile).Length != 0);
    }

    public Task PauseAsync(string id) { return ChangeAsync(id, "pause"); }
    public Task ResumeAsync(string id) { return ChangeAsync(id, "resume"); }
    public Task RemoveAsync(string id) { return ChangeAsync(id, "remove"); }

    private async Task ChangeAsync(string id, string action)
    {
        RequireGid(id);
        await operations.WaitAsync().ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            if (!HasEngineState())
            {
                if (action == "remove" && ForgetHistory(id)) return;
                throw new InvalidOperationException("没有找到要操作的下载任务。");
            }
            await EnsureStartedAsync().ConfigureAwait(false);
            for (int attempt = 0; attempt < 2; attempt++)
            {
                Dictionary<string, object> row;
                try { row = await TellStatusAsync(id).ConfigureAwait(false); }
                catch (MagnetRpcException)
                {
                    if (action == "remove" && ForgetHistory(id)) return;
                    throw;
                }
                var gid = ReadString(row, "gid");
                string state = ReadString(row, "status");
                try
                {
                    if (action == "pause" && (state == "active" || state == "waiting"))
                        await RpcAsync("aria2.forcePause", gid).ConfigureAwait(false);
                    if (action == "resume" && state == "paused")
                        await RpcAsync("aria2.unpause", gid).ConfigureAwait(false);
                    if (action == "remove")
                    {
                        var method = state == "complete" || state == "error" || state == "removed"
                            ? "aria2.removeDownloadResult" : "aria2.forceRemove";
                        await RpcAsync(method, gid).ConfigureAwait(false);
                        requests.Remove(id);
                        requests.Remove(gid);
                        magnets.Remove(ReadString(row, "infoHash"));
                        ForgetHistory(gid);
                    }
                }
                catch (MagnetRpcException)
                {
                    // A magnet can hand over from its metadata task while an action is sent.
                    if (attempt == 0) continue;
                    throw;
                }
                await SaveSessionAsync().ConfigureAwait(false);
                return;
            }
        }
        finally
        {
            operations.Release();
        }
    }

    private async Task<Dictionary<string, object>> TellStatusAsync(string id, string[] keys = null,
        CancellationToken cancellationToken = default(CancellationToken))
    {
        keys = keys ?? StatusKeys;
        var row = AsObject(await RpcAsync(cancellationToken, "aria2.tellStatus", id, keys).ConfigureAwait(false));
        var child = ReadArray(row, "followedBy").FirstOrDefault() as string;
        if (IsGid(child))
            row = AsObject(await RpcAsync(cancellationToken, "aria2.tellStatus", child, keys).ConfigureAwait(false));
        return row;
    }

    private static bool IsGid(string id)
    {
        return !String.IsNullOrEmpty(id) && Regex.IsMatch(id, @"\A[0-9a-fA-F]{16}\z");
    }

    private static void RequireGid(string id)
    {
        if (!IsGid(id)) throw new ArgumentException("没有找到要操作的下载任务。", "id");
    }

    private async Task<List<Dictionary<string, object>>> SnapshotAsync(bool includeStopped)
    {
        var calls = new List<Task<object>>
        {
            RpcAsync("aria2.tellActive", (object)StatusKeys),
            RpcAsync("aria2.tellWaiting", 0, 65535, StatusKeys)
        };
        if (includeStopped) calls.Add(RpcAsync("aria2.tellStopped", 0, 1000, StatusKeys));
        var groups = await Task.WhenAll(calls).ConfigureAwait(false);
        return groups.OfType<object[]>().SelectMany(group => group)
            .OfType<Dictionary<string, object>>()
            .GroupBy(row => ReadString(row, "gid"))
            .Select(rows => rows.Last()).ToList();
    }

    private async Task SaveSessionAsync()
    {
        // aria2 also snapshots periodically and at graceful shutdown.
        try { await RpcAsync("aria2.saveSession").ConfigureAwait(false); }
        catch (HttpRequestException) { }
        catch (TaskCanceledException) { }
        catch (MagnetRpcException) { }
    }

    private void ReadHistory()
    {
        if (!File.Exists(historyFile)) return;
        try
        {
            if (new FileInfo(historyFile).Length > 32 * 1024 * 1024) return;
            var serializer = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
            var rows = serializer.Deserialize<List<MagnetTask>>(File.ReadAllText(historyFile));
            if (rows == null) return;
            history.AddRange(rows.Where(item => item != null && item.State == "complete" && IsGid(item.Id))
                .GroupBy(item => item.Id, StringComparer.OrdinalIgnoreCase).Select(items => items.Last()));
            TrimHistory();
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
    }

    private bool TrimHistory()
    {
        if (history.Count <= CompletedHistoryLimit) return false;
        history.RemoveRange(0, history.Count - CompletedHistoryLimit);
        return true;
    }

    private bool ForgetHistory(string id)
    {
        if (history.RemoveAll(item => String.Equals(item.Id, id, StringComparison.OrdinalIgnoreCase)) == 0)
            return false;
        WriteHistory();
        return true;
    }

    private void WriteHistory()
    {
        string temporary = historyFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            Directory.CreateDirectory(dataDirectory);
            var serializer = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
            File.WriteAllText(temporary, serializer.Serialize(history), Encoding.UTF8);
            if (File.Exists(historyFile)) File.Replace(temporary, historyFile, null);
            else File.Move(temporary, historyFile);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        finally
        {
            try { File.Delete(temporary); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    private async Task EnsureStartedAsync()
    {
        ThrowIfDisposed();
        if (ProcessIsRunning(process)) return;
        string executable = await resolveBinary().ConfigureAwait(false);
        ThrowIfDisposed();
        if (String.IsNullOrWhiteSpace(executable) || !File.Exists(executable))
            throw new FileNotFoundException("找不到 aria2 下载引擎。");
        Directory.CreateDirectory(dataDirectory);
        if (!File.Exists(sessionFile))
        {
            using (File.Open(sessionFile, FileMode.OpenOrCreate)) { }
        }
        int port = FreeLocalPort();
        secret = NewSecret();
        endpoint = new Uri("http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture) + "/jsonrpc");
        string parentId;
        using (var owner = Process.GetCurrentProcess()) parentId = owner.Id.ToString(CultureInfo.InvariantCulture);
        var args = new[]
        {
            "--no-conf=true", "--enable-rpc=true", "--rpc-listen-all=false", "--rpc-allow-origin-all=false",
            "--rpc-secret=" + secret, "--rpc-listen-port=" + port.ToString(CultureInfo.InvariantCulture),
            "--rpc-max-request-size=12M",
            "--input-file=" + sessionFile, "--save-session=" + sessionFile, "--save-session-interval=10",
            "--dht-file-path=" + Path.Combine(dataDirectory, "dht.dat"),
            "--dht-file-path6=" + Path.Combine(dataDirectory, "dht6.dat"),
            "--dir=" + dataDirectory, "--enable-dht=true", "--enable-peer-exchange=true",
            "--continue=true", "--allow-overwrite=false", "--auto-file-renaming=true", "--seed-time=0",
            "--split=8", "--max-connection-per-server=8", "--min-split-size=1M",
            "--connect-timeout=15", "--timeout=45", "--max-tries=5", "--retry-wait=3",
            "--max-download-result=1000", "--summary-interval=0", "--console-log-level=warn",
            "--stop-with-process=" + parentId
        }.Concat(LimitOptions(maxActive, downloadLimit, uploadLimit)
            .Select(option => "--" + option.Key + "=" + option.Value));
        var info = new ProcessStartInfo
        {
            FileName = Path.GetFullPath(executable),
            Arguments = String.Join(" ", args.Select(QuoteArg)),
            WorkingDirectory = dataDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        Process child;
        lock (lifecycle)
        {
            ThrowIfDisposed();
            if (process != null) process.Dispose();
            child = Process.Start(info);
            if (child == null) throw new InvalidOperationException("无法启动 aria2 下载引擎。");
            process = child;
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
        }

        try
        {
            for (int attempt = 0; attempt < 40 && ProcessIsRunning(child); attempt++)
            {
                ThrowIfDisposed();
                try
                {
                    using (var timeout = new CancellationTokenSource(400))
                    {
                        var version = AsObject(await RpcAsync(timeout.Token, "aria2.getVersion").ConfigureAwait(false));
                        if (!String.IsNullOrEmpty(ReadString(version, "version"))) return;
                    }
                }
                catch (HttpRequestException) { }
                catch (TaskCanceledException) { }
                catch (MagnetRpcException) { }
                await Task.Delay(75).ConfigureAwait(false);
            }
            throw new InvalidOperationException("下载引擎没有响应。请关闭工具后重新打开。");
        }
        catch
        {
            lock (lifecycle)
            {
                if (process == child)
                {
                    StopProcess(child);
                    process = null;
                }
            }
            throw;
        }
    }

    private Task<object> RpcAsync(string method, params object[] args)
    {
        return RpcAsync(CancellationToken.None, method, args);
    }

    private async Task<object> RpcAsync(CancellationToken cancel, string method, params object[] args)
    {
        var serializer = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
        var parameters = new List<object> { "token:" + secret };
        parameters.AddRange(args);
        var request = new Dictionary<string, object>
        {
            { "jsonrpc", "2.0" }, { "id", "list" }, { "method", method }, { "params", parameters }
        };
        using (var body = new StringContent(serializer.Serialize(request), Encoding.UTF8, "application/json"))
        using (var response = await client.PostAsync(endpoint, body, cancel).ConfigureAwait(false))
        {
            var text = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            Dictionary<string, object> payload;
            try { payload = AsObject(serializer.DeserializeObject(text)); }
            catch (ArgumentException)
            {
                response.EnsureSuccessStatusCode();
                throw new MagnetRpcException("引擎返回了无效结果。");
            }
            var errorInfo = ReadObject(payload, "error");
            if (errorInfo != null) throw new MagnetRpcException(ReadString(errorInfo, "message"));
            response.EnsureSuccessStatusCode();
            object result;
            if (payload == null || !payload.TryGetValue("result", out result))
                throw new MagnetRpcException("引擎返回了无效结果。");
            return result;
        }
    }

    private static Dictionary<string, object> AsObject(object value) { return value as Dictionary<string, object>; }

    private static Dictionary<string, object> ReadObject(Dictionary<string, object> row, string key)
    {
        object value;
        return row != null && row.TryGetValue(key, out value) ? AsObject(value) : null;
    }

    private static object[] ReadArray(Dictionary<string, object> row, string key)
    {
        object value;
        return row != null && row.TryGetValue(key, out value) ? value as object[] ?? new object[0] : new object[0];
    }

    private static string ReadString(Dictionary<string, object> row, string key)
    {
        object value;
        return row != null && row.TryGetValue(key, out value)
            ? Convert.ToString(value, CultureInfo.InvariantCulture) ?? "" : "";
    }

    private static long ReadNumber(Dictionary<string, object> row, string key)
    {
        long parsed;
        return Int64.TryParse(ReadString(row, key), NumberStyles.None, CultureInfo.InvariantCulture, out parsed) ? parsed : 0;
    }

    private static int FreeLocalPort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        try
        {
            listener.Start();
            return ((IPEndPoint)listener.LocalEndpoint).Port;
        }
        finally { listener.Stop(); }
    }

    private static string NewSecret()
    {
        var value = new byte[24];
        using (var random = RandomNumberGenerator.Create()) random.GetBytes(value);
        return BitConverter.ToString(value).Replace("-", "");
    }

    internal static string QuoteArg(string value)
    {
        var buffer = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char symbol in value)
        {
            if (symbol == '\\')
            {
                backslashes++;
                continue;
            }
            buffer.Append('\\', symbol == '"' ? backslashes * 2 + 1 : backslashes);
            buffer.Append(symbol);
            backslashes = 0;
        }
        buffer.Append('\\', backslashes * 2);
        return buffer.Append('"').ToString();
    }

    private static string GetMagnetHash(string magnet)
    {
        if (!magnet.StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase) ||
            magnet.Length > 24000 || magnet.Any(Char.IsControl))
            throw new ArgumentException("请输入有效的 magnet:? 磁力链接。", "magnet");
        foreach (var field in magnet.Substring(8).Split('&'))
        {
            if (!field.StartsWith("xt=", StringComparison.OrdinalIgnoreCase)) continue;
            string value = Uri.UnescapeDataString(field.Substring(3));
            if (!value.StartsWith("urn:btih:", StringComparison.OrdinalIgnoreCase)) continue;
            var hash = value.Substring(9).ToUpperInvariant();
            if (Regex.IsMatch(hash, @"\A[0-9A-F]{40}\z")) return hash;
            if (Regex.IsMatch(hash, @"\A[A-Z2-7]{32}\z"))
            {
                const string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
                var bytes = new byte[20];
                var accumulator = 0;
                var remainingBits = 0;
                var index = 0;
                foreach (char ch in hash)
                {
                    accumulator = accumulator << 5 | alphabet.IndexOf(ch);
                    remainingBits += 5;
                    if (remainingBits >= 8)
                    {
                        remainingBits -= 8;
                        bytes[index++] = (byte)(accumulator >> remainingBits);
                    }
                }
                return BitConverter.ToString(bytes).Replace("-", "");
            }
        }
        throw new ArgumentException("该磁力链接没有可识别的 BitTorrent v1（btih）信息哈希。", "magnet");
    }

    private static string ReadMagnetParameter(string magnet, string parameter)
    {
        var prefix = parameter + "=";
        foreach (var field in magnet.Substring(8).Split('&'))
            if (field.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return Uri.UnescapeDataString(field.Substring(prefix.Length).Replace("+", " "));
        return "";
    }

    private void ThrowIfDisposed()
    {
        if (disposed) throw new ObjectDisposedException("MagnetEngine");
    }

    private static bool ProcessIsRunning(Process child)
    {
        if (child == null) return false;
        try { return !child.HasExited; }
        catch (InvalidOperationException) { return false; }
    }

    private static void StopProcess(Process child)
    {
        try { if (ProcessIsRunning(child)) child.Kill(); }
        catch (System.ComponentModel.Win32Exception) { }
        catch (InvalidOperationException) { }
        finally { child.Dispose(); }
    }

    public void Dispose()
    {
        lock (lifecycle)
        {
            if (disposed) return;
            disposed = true;
            if (process != null)
            {
                if (ProcessIsRunning(process))
                {
                    try
                    {
                        using (var timeout = new CancellationTokenSource(1500))
                            RpcAsync(timeout.Token, "aria2.shutdown").GetAwaiter().GetResult();
                        process.WaitForExit(1500);
                    }
                    catch (Exception) { }
                }
                StopProcess(process);
                process = null;
            }
            client.Dispose();
        }
    }

    private sealed class MagnetRpcException : Exception
    {
        public MagnetRpcException(string message) : base(String.IsNullOrWhiteSpace(message)
            ? "aria2 无法完成这个操作。" : message) { }
    }

    private sealed class DownloadRequest
    {
        public string Source, Protocol, Name, InfoHash, Directory;
        public bool Torrent;
        public Dictionary<string, string> Options;
    }
}
