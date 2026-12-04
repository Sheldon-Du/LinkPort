using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

public sealed class DownloadBackend : IDisposable
{
    private const string AriaRelease = "https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip";
    private const string ArchiveHash = "67D015301EEF0B612191212D564C5BB0A14B5B9C4796B76454276A4D28D9B288";
    private const string EngineHash = "BE2099C214F63A3CB4954B09A0BECD6E2E34660B886D4C898D260FEBFE9D70C2";
    private static readonly Guid WindowsDownloads = new Guid("374DE290-123F-4565-9164-39C4925E467B");
    private readonly string enginePath;
    private readonly string settingsPath;
    private readonly string browserInbox;
    private readonly string browserPrompts;
    private readonly string bundledEngineArchive;
    private readonly JavaScriptSerializer serializer = new JavaScriptSerializer();
    private readonly Settings settings;
    private readonly SemaphoreSlim configuration = new SemaphoreSlim(1, 1);
    private readonly HashSet<string> claimedBrowserPrompts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private bool limitsApplied;
    private DateTime nextInboxAttempt;

    public event Action<string> SetupProgress;
    public MagnetEngine Magnet { get; private set; }
    public bool EngineAvailable { get { return File.Exists(enginePath); } }
    public Settings Preferences { get { return settings; } }

    public sealed class Settings
    {
        public string DefaultDirectory { get; set; }
        public int Concurrent { get; set; }
        public int Connections { get; set; }
        public int DownloadKilobytes { get; set; }
        public int UploadKilobytes { get; set; }
        public bool Categorize { get; set; }
        public string Proxy { get; set; }
        public ScheduleSettings Schedule { get; set; }
        public List<string> ScheduleHeldIds { get; set; }

        public Settings()
        {
            Concurrent = 4;
            Connections = 8;
            Schedule = new ScheduleSettings();
            ScheduleHeldIds = new List<string>();
        }
    }

    public sealed class BrowserRequest
    {
        public string url { get; set; }
        public string filename { get; set; }
        public string referer { get; set; }
        public string size { get; set; }
    }

    public sealed class BrowserPrompt
    {
        public string Url { get; private set; }
        public string FileName { get; private set; }
        public string Referer { get; private set; }
        public long Size { get; private set; }
        internal string InboxFile { get; private set; }

        internal BrowserPrompt(string inboxFile, string url, string fileName, string referer, long size)
        {
            InboxFile = inboxFile;
            Url = url;
            FileName = fileName;
            Referer = referer;
            Size = size;
        }
    }

    public DownloadBackend() : this(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LinkPort"))
    {
    }

    internal DownloadBackend(string dataDirectory)
    {
        dataDirectory = Path.GetFullPath(dataDirectory);
        Directory.CreateDirectory(dataDirectory);
        enginePath = Path.Combine(dataDirectory, "aria2-1.37.0", "aria2c.exe");
        bundledEngineArchive = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "components", "aria2-1.37.0-win-64bit-build1.zip");
        settingsPath = Path.Combine(dataDirectory, "settings-v2.json");
        browserInbox = Path.Combine(dataDirectory, "browser-inbox");
        browserPrompts = Path.Combine(dataDirectory, "browser-prompts");
        string initialSettings = File.Exists(settingsPath) ? settingsPath : Path.Combine(dataDirectory, "settings.json");
        try
        {
            if (File.Exists(initialSettings)) settings = serializer.Deserialize<Settings>(File.ReadAllText(initialSettings));
        }
        catch (IOException) { }
        catch (InvalidOperationException) { }
        catch (ArgumentException) { }
        settings = settings ?? new Settings();
        if (String.IsNullOrWhiteSpace(settings.DefaultDirectory)) settings.DefaultDirectory = GetDownloads();
        settings.Concurrent = Math.Max(1, Math.Min(16, settings.Concurrent));
        settings.Connections = Math.Max(1, Math.Min(16, settings.Connections));
        settings.DownloadKilobytes = Math.Max(0, settings.DownloadKilobytes);
        settings.UploadKilobytes = Math.Max(0, settings.UploadKilobytes);
        settings.Schedule = settings.Schedule ?? new ScheduleSettings();
        settings.ScheduleHeldIds = settings.ScheduleHeldIds ?? new List<string>();
        Magnet = new MagnetEngine(Path.Combine(dataDirectory, "magnet"), ResolveAria2Async);
    }

    public string DefaultDirectory
    {
        get { return settings.DefaultDirectory; }
        set
        {
            string full = GetFolder(value);
            if (String.Equals(full, settings.DefaultDirectory, StringComparison.OrdinalIgnoreCase)) return;
            settings.DefaultDirectory = full;
            SaveSettings();
        }
    }

    public void SaveSettings()
    {
        string temp = settingsPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temp, serializer.Serialize(settings), new UTF8Encoding(false));
            ReplaceFile(temp, settingsPath);
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    public bool IsMagnet(string link)
    {
        return link != null && link.TrimStart().StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase);
    }

    public async Task<string> SubmitAsync(string link, string folder, TransferOptions options = null)
    {
        string torrent = LocalTorrent(link);
        bool magnet = IsMagnet(link);
        if (torrent != null || magnet)
            return await SubmitPreparedAsync(torrent ?? ValidateLink(link), folder, options, torrent != null, magnet);
        return await SubmitPreparedAsync(ValidateLink(link), folder, options, false, false);
    }

    private async Task<string> SubmitPreparedAsync(string link, string folder, TransferOptions input, bool torrent, bool magnet,
        bool categorize = true)
    {
        string directory = GetFolder(folder);
        var options = input == null ? new TransferOptions() : new TransferOptions {
            FileName = input.FileName, Referer = input.Referer, UserName = input.UserName,
            Password = input.Password, Checksum = input.Checksum, Queued = input.Queued
        };
        options.FileName = ValidateFileName(options.FileName);
        options.Referer = ValidateWebAddress(options.Referer, "来源页面");
        options.Proxy = ValidateWebAddress(settings.Proxy, "代理地址");
        options.Connections = settings.Connections;
        if (!String.IsNullOrEmpty(options.Checksum))
        {
            if (!Regex.IsMatch(options.Checksum, "^[a-fA-F0-9]{64}$")) throw new ArgumentException("SHA-256 应为 64 位十六进制字符。");
            options.Checksum = "sha-256=" + options.Checksum.ToLowerInvariant();
        }
        if (categorize && settings.Categorize) directory = Path.Combine(directory, Category(link, options.FileName, magnet || torrent));
        Directory.CreateDirectory(directory);
        await ApplyLimitsAsync(false);
        bool scheduleHeld = !options.Queued && settings.Schedule.Enabled && !settings.Schedule.RunsOn(DateTime.Now);
        if (scheduleHeld) options.Queued = true;
        string id = torrent ? await Magnet.AddTorrentAsync(link, directory, options) :
            await Magnet.AddUriAsync(link, directory, options);
        if (scheduleHeld)
        {
            if (!settings.ScheduleHeldIds.Contains(id)) settings.ScheduleHeldIds.Add(id);
            SaveSettings();
        }
        return id;
    }

    public async Task ApplyLimitsAsync(bool refresh)
    {
        await configuration.WaitAsync();
        try
        {
            if (limitsApplied && !refresh) return;
            await Magnet.SetLimitsAsync(settings.Concurrent, settings.DownloadKilobytes, settings.UploadKilobytes);
            limitsApplied = true;
        }
        finally { configuration.Release(); }
    }

    public async Task<bool> RunScheduleAsync(List<MagnetTask> entries)
    {
        bool changed = false;
        foreach (var item in entries)
        {
            if (String.IsNullOrEmpty(item.PreviousId) || !settings.ScheduleHeldIds.Remove(item.PreviousId)) continue;
            if (!settings.ScheduleHeldIds.Contains(item.Id)) settings.ScheduleHeldIds.Add(item.Id);
            changed = true;
        }
        var outstanding = new HashSet<string>(entries.Where(item => item.State == "active" || item.State == "waiting" ||
            item.State == "paused").Select(item => item.Id), StringComparer.OrdinalIgnoreCase);
        if (settings.ScheduleHeldIds.RemoveAll(id => !outstanding.Contains(id)) > 0) changed = true;
        if (settings.Schedule.Enabled && !settings.Schedule.RunsOn(DateTime.Now))
        {
            foreach (var item in entries.Where(item => item.State == "active" || item.State == "waiting"))
            {
                await Magnet.PauseAsync(item.Id);
                if (!settings.ScheduleHeldIds.Contains(item.Id)) settings.ScheduleHeldIds.Add(item.Id);
                changed = true;
            }
        }
        else
        {
            foreach (string id in settings.ScheduleHeldIds.ToArray())
            {
                var item = entries.FirstOrDefault(row => row.Id == id);
                if (item != null && item.State == "paused") await Magnet.ResumeAsync(id);
                settings.ScheduleHeldIds.Remove(id);
                changed = true;
            }
        }
        if (changed) SaveSettings();
        return changed;
    }

    public async Task<int> ImportBrowserInboxAsync()
    {
        if (!Directory.Exists(browserInbox) || DateTime.UtcNow < nextInboxAttempt) return 0;
        int imported = 0;
        foreach (string file in Directory.EnumerateFiles(browserInbox, "*.json").OrderBy(x => File.GetCreationTimeUtc(x)).Take(4))
        {
            BrowserRequest item;
            try
            {
                if (new FileInfo(file).Length > 65536) throw new ArgumentException("浏览器任务过大。");
                item = serializer.Deserialize<BrowserRequest>(File.ReadAllText(file));
                if (item == null) throw new ArgumentException("浏览器任务格式不正确。");
                ValidateLink(item.url);
                ValidateFileName(item.filename);
                ValidateWebAddress(item.referer, "来源页面");
            }
            catch (ArgumentException) { File.Move(file, file + ".invalid"); continue; }
            catch (InvalidOperationException) { File.Move(file, file + ".invalid"); continue; }
            try
            {
                await SubmitAsync(item.url, DefaultDirectory, new TransferOptions { FileName = item.filename, Referer = item.referer });
                File.Delete(file);
                imported++;
            }
            catch
            {
                nextInboxAttempt = DateTime.UtcNow.AddSeconds(20);
                throw;
            }
        }
        return imported;
    }

    public BrowserPrompt TryGetBrowserPrompt()
    {
        if (!Directory.Exists(browserPrompts)) return null;
        foreach (string file in Directory.EnumerateFiles(browserPrompts, "*.json").OrderBy(File.GetCreationTimeUtc))
        {
            lock (claimedBrowserPrompts)
            {
                if (claimedBrowserPrompts.Contains(file)) continue;
            }
            try
            {
                if (new FileInfo(file).Length > 65536) throw new ArgumentException("浏览器任务过大。");
                var item = serializer.Deserialize<BrowserRequest>(File.ReadAllText(file));
                if (item == null) throw new ArgumentException("浏览器任务格式不正确。");
                string url = ValidateLink(item.url);
                string referer = ValidateWebAddress(item.referer, "来源页面");
                long size;
                if (!Int64.TryParse(item.size, out size) || size < 0) size = 0;
                return new BrowserPrompt(file, url, SuggestedBrowserFileName(url, item.filename), referer, size);
            }
            catch (FileNotFoundException) { }
            catch (ArgumentException) { QuarantineBrowserPrompt(file); }
            catch (InvalidOperationException) { QuarantineBrowserPrompt(file); }
        }
        return null;
    }

    public async Task<string> SubmitBrowserPromptAsync(BrowserPrompt prompt, string directory, string filename, bool queued)
    {
        string file = BrowserPromptFile(prompt);
        bool magnet = IsMagnet(prompt.Url);
        string name = magnet ? "" : ValidateFileName(filename);
        if (!magnet && name.Length == 0) throw new ArgumentException("请输入保存文件名。");
        lock (claimedBrowserPrompts)
        {
            if (!File.Exists(file) || !claimedBrowserPrompts.Add(file))
                throw new InvalidOperationException("此下载请求已经处理。");
        }

        string id;
        try
        {
            id = await SubmitPreparedAsync(prompt.Url, directory, new TransferOptions {
                FileName = name, Referer = prompt.Referer, Queued = queued
            }, false, magnet, false);
        }
        catch
        {
            lock (claimedBrowserPrompts) claimedBrowserPrompts.Remove(file);
            throw;
        }

        lock (claimedBrowserPrompts)
        {
            try
            {
                File.Delete(file);
                claimedBrowserPrompts.Remove(file);
            }
            // Keep the request claimed for this process if cleanup is blocked after submission.
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        return id;
    }

    public void DismissBrowserPrompt(BrowserPrompt prompt)
    {
        string file = BrowserPromptFile(prompt);
        lock (claimedBrowserPrompts)
        {
            if (claimedBrowserPrompts.Contains(file)) throw new InvalidOperationException("此下载请求已经处理。");
            File.Delete(file);
        }
    }

    private string BrowserPromptFile(BrowserPrompt prompt)
    {
        if (prompt == null || !String.Equals(Path.GetDirectoryName(prompt.InboxFile), browserPrompts, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("下载请求不属于此任务目录。");
        return prompt.InboxFile;
    }

    private static void QuarantineBrowserPrompt(string file)
    {
        try { File.Move(file, file + ".invalid"); }
        catch (FileNotFoundException) { }
    }

    private static string SuggestedBrowserFileName(string url, string provided)
    {
        string name = BrowserFileNameOrEmpty(provided);
        if (name.Length != 0) return name;
        Uri uri;
        if (Uri.TryCreate(url, UriKind.Absolute, out uri) && uri.Scheme != "magnet")
        {
            string leaf = uri.Segments.LastOrDefault();
            if (!String.IsNullOrEmpty(leaf) && !leaf.EndsWith("/", StringComparison.Ordinal))
                name = BrowserFileNameOrEmpty(Uri.UnescapeDataString(leaf));
        }
        return name.Length == 0 ? "下载文件" : name;
    }

    private static string BrowserFileNameOrEmpty(string value)
    {
        try
        {
            string name = ValidateFileName(value);
            return name.EndsWith(".crdownload", StringComparison.OrdinalIgnoreCase) ? "" : name;
        }
        catch (ArgumentException) { return ""; }
    }

    private static string LocalTorrent(string value)
    {
        string input = (value ?? "").Trim();
        if (!input.EndsWith(".torrent", StringComparison.OrdinalIgnoreCase) || !Path.IsPathRooted(input)) return null;
        string full = Path.GetFullPath(input);
        if (!File.Exists(full)) throw new ArgumentException("找不到指定的 .torrent 文件。");
        return full;
    }

    private static string ValidateFileName(string value)
    {
        string name = (value ?? "").Trim();
        if (name.Length == 0) return "";
        if (name.Length > 200 || name == "." || name.EndsWith(".") || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
            Regex.IsMatch(name, @"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)", RegexOptions.IgnoreCase))
            throw new ArgumentException("文件名包含 Windows 不支持的字符或名称。");
        return name;
    }

    public static string ValidateWebAddress(string value, string fieldName)
    {
        string text = (value ?? "").Trim();
        Uri uri;
        if (text.Length == 0) return "";
        if (text.Length > 24000 || text.Any(Char.IsControl) || !Uri.TryCreate(text, UriKind.Absolute, out uri) ||
            !(uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps) ||
            String.IsNullOrEmpty(uri.Host) || !String.IsNullOrEmpty(uri.UserInfo))
            throw new ArgumentException(fieldName + "需要是有效的 HTTP 或 HTTPS 地址。");
        return text;
    }

    private static string Category(string source, string name, bool bitTorrent)
    {
        if (bitTorrent) return "磁力和种子";
        Uri uri;
        if (String.IsNullOrEmpty(name) && Uri.TryCreate(source, UriKind.Absolute, out uri)) name = uri.AbsolutePath;
        string extension = (Path.GetExtension(name ?? "") ?? "").ToLowerInvariant();
        if (new[] { ".zip", ".rar", ".7z", ".gz", ".xz", ".tar" }.Contains(extension)) return "压缩包";
        if (new[] { ".pdf", ".txt", ".csv", ".doc", ".docx", ".pptx", ".xlsx", ".epub" }.Contains(extension)) return "文档";
        if (new[] { ".jpg", ".jpeg", ".png", ".gif", ".webp" }.Contains(extension)) return "图片";
        if (new[] { ".mp4", ".webm", ".mkv", ".mov", ".m4a", ".mp3", ".wav", ".flac" }.Contains(extension)) return "音视频";
        if (new[] { ".exe", ".msi", ".iso", ".dll", ".apk" }.Contains(extension)) return "程序";
        return "其他";
    }

    internal string ValidateLink(string link)
    {
        link = (link ?? "").Trim();
        if (link.Length == 0 || link.Length > 24000 || link.Any(Char.IsControl) || link.Contains("\""))
            throw new ArgumentException("请输入一条有效的下载链接。");
        if (IsMagnet(link))
        {
            bool supportedHash = link.Substring(8).Split('&').Any(parameter =>
            {
                string[] parts = parameter.Split(new[] { '=' }, 2);
                return parts.Length == 2 && parts[0].Equals("xt", StringComparison.OrdinalIgnoreCase) &&
                    Regex.IsMatch(Uri.UnescapeDataString(parts[1]), @"^urn:btih:([0-9a-f]{40}|[a-z2-7]{32})$",
                        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
            });
            if (!supportedHash) throw new ArgumentException("此磁力链接缺少可用的 BT v1 信息哈希。支持含 BT v1 的混合链接。");
            return link;
        }
        Uri uri;
        if (!Uri.TryCreate(link, UriKind.Absolute, out uri) || String.IsNullOrEmpty(uri.Host) || !String.IsNullOrEmpty(uri.UserInfo) ||
            !(uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeFtp))
            throw new ArgumentException("请输入 HTTP、HTTPS、FTP 或磁力链接。");
        return link;
    }

    private static string GetFolder(string directory)
    {
        if (String.IsNullOrWhiteSpace(directory) || !Path.IsPathRooted(directory.Trim()))
            throw new ArgumentException("请选择一个本地或网络文件夹。");
        return Path.GetFullPath(directory.Trim());
    }

    [DllImport("shell32.dll")]
    private static extern int SHGetKnownFolderPath(ref Guid folder, uint flags, IntPtr token, out IntPtr path);

    private static string GetDownloads()
    {
        Guid id = WindowsDownloads;
        IntPtr result;
        if (SHGetKnownFolderPath(ref id, 0, IntPtr.Zero, out result) == 0)
        {
            try { return Marshal.PtrToStringUni(result); }
            finally { Marshal.FreeCoTaskMem(result); }
        }
        if (result != IntPtr.Zero) Marshal.FreeCoTaskMem(result);
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
    }

    private async Task<string> ResolveAria2Async()
    {
        if (!Environment.Is64BitOperatingSystem) throw new PlatformNotSupportedException("下载组件需要 64 位 Windows。");
        if (File.Exists(enginePath) && await Task.Run(() =>
        {
            using (var input = File.OpenRead(enginePath)) return Hash(input) == EngineHash;
        }).ConfigureAwait(false)) return enginePath;
        ReportSetup("正在准备下载引擎…");
        string stage = null;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(enginePath));
            stage = enginePath + "." + Guid.NewGuid().ToString("N") + ".tmp";
            if (File.Exists(bundledEngineArchive))
            {
                using (var archive = File.OpenRead(bundledEngineArchive))
                    await InstallVerifiedEngineAsync(archive, stage).ConfigureAwait(false);
            }
            else
            {
                const int maxArchiveBytes = 16 * 1024 * 1024;
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
                using (var client = new HttpClient { Timeout = TimeSpan.FromSeconds(90) })
                using (var response = await client.GetAsync(AriaRelease, HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false))
                {
                    response.EnsureSuccessStatusCode();
                    if (response.Content.Headers.ContentLength.GetValueOrDefault() > maxArchiveBytes)
                        throw new IOException("下载的组件包超出预期大小。");
                    using (var source = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                    using (var archive = new MemoryStream())
                    {
                        var buffer = new byte[64 * 1024];
                        int size;
                        while ((size = await source.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) != 0)
                        {
                            if (archive.Length + size > maxArchiveBytes) throw new IOException("组件包超出预期大小。");
                            archive.Write(buffer, 0, size);
                        }
                        archive.Position = 0;
                        await InstallVerifiedEngineAsync(archive, stage).ConfigureAwait(false);
                    }
                }
            }
            ReplaceFile(stage, enginePath);
        }
        catch (HttpRequestException error)
        {
            throw new IOException("无法从 aria2 官方发布页取得下载组件。请检查网络连接后重试。", error);
        }
        catch (TaskCanceledException error)
        {
            throw new IOException("获取下载组件超时，请重试。", error);
        }
        finally { if (stage != null && File.Exists(stage)) File.Delete(stage); }
        ReportSetup("下载引擎已就绪。");
        return enginePath;
    }

    private static async Task InstallVerifiedEngineAsync(Stream archive, string stage)
    {
        if (Hash(archive) != ArchiveHash) throw new IOException("aria2 安装包的校验未通过。");
        archive.Position = 0;
        using (var zip = new ZipArchive(archive, ZipArchiveMode.Read, true))
        {
            var app = zip.GetEntry("aria2-1.37.0-win-64bit-build1/aria2c.exe");
            if (app == null) throw new IOException("安装包缺少 aria2c.exe。");
            using (var entry = app.Open())
            using (var file = new FileStream(stage, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 65536, true))
            {
                await entry.CopyToAsync(file).ConfigureAwait(false);
                file.Position = 0;
                if (Hash(file) != EngineHash) throw new IOException("aria2 程序文件的校验未通过。");
            }
        }
    }

    private static void ReplaceFile(string from, string to)
    {
        if (File.Exists(to)) File.Replace(from, to, null);
        else File.Move(from, to);
    }

    private static string Hash(Stream stream)
    {
        using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "");
    }

    private void ReportSetup(string message)
    {
        var handler = SetupProgress;
        if (handler != null) handler(message);
    }

    public void Dispose()
    {
        Magnet.Dispose();
    }
}
