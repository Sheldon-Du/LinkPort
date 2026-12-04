using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal static class NativeBridge
{
    private const string Origin = "chrome-extension://dpjjoinmliiajloiocdjdjdjahjnfigm/";
    private const string CombinedOrigin = "chrome-extension://nmpmphacpdnnnjngpelaiafflggobnog/";
    private const string Host = "com.linkport.bridge";
    private const int MessageLimit = 1024 * 1024;
    private const string InstanceMutex = "Local\\LinkPort.DownloadCenter";
    private static readonly Version FirstPromptVersion = new Version(2, 0, 2, 0);
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer
    {
        MaxJsonLength = MessageLimit,
        RecursionLimit = 12
    };

    private static int Main(string[] args)
    {
        try
        {
            string executable = Assembly.GetExecutingAssembly().Location;
            string app = Path.Combine(Path.GetDirectoryName(executable), "LinkPort.exe");
            string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LinkPort");
            if (args.Length == 1 && args[0] == "--register")
            {
                Register(executable, data);
                Console.WriteLine("LinkPort browser connection is ready in Chrome and Edge.");
                return 0;
            }
            if (args.Length == 0 || (args[0] != Origin && args[0] != CombinedOrigin)) return 1;
            using (var input = Console.OpenStandardInput())
            using (var output = Console.OpenStandardOutput())
            {
                var length = new byte[4];
                if (!ReadExactly(input, length)) return 0;
                int count = BitConverter.ToInt32(length, 0);
                if (count < 2 || count > MessageLimit) return 1;
                var payload = new byte[count];
                if (!ReadExactly(input, payload)) return 1;
                object result;
                try
                {
                    var request = Json.DeserializeObject(Utf8.GetString(payload)) as Dictionary<string, object>;
                    result = Dispatch(request, app, data);
                }
                catch (Exception)
                {
                    result = new { ok = false, message = "本机连接未能保存任务。请检查 LinkPort 目录后重试。" };
                }
                byte[] message = Utf8.GetBytes(Json.Serialize(result));
                output.Write(BitConverter.GetBytes(message.Length), 0, 4);
                output.Write(message, 0, message.Length);
                output.Flush();
            }
            return 0;
        }
        catch (Exception)
        {
            Console.Error.WriteLine("LinkPort browser connection could not be opened.");
            return 1;
        }
    }

    private static bool ReadExactly(Stream stream, byte[] buffer)
    {
        int offset = 0;
        while (offset < buffer.Length)
        {
            int read = stream.Read(buffer, offset, buffer.Length - offset);
            if (read == 0) return false;
            offset += read;
        }
        return true;
    }

    internal static object Dispatch(Dictionary<string, object> request, string app, string data)
    {
        if (!File.Exists(app)) return new { ok = false, message = "找不到同一目录中的 LinkPort.exe。" };
        string action = ReadString(request, "action");
        if (action == "ping") return new { ok = true, savePrompt = SupportsSavePrompt(app), tiktokBatch = true, tiktokPrompt = true };
        string inbox = Path.Combine(data, "browser-inbox");
        string prompts = Path.Combine(data, "browser-prompts");
        string reservations = Path.Combine(data, "browser-prompt-reservations");
        if (action == "enqueueTikTok") return EnqueueTikTok(request, app, inbox, prompts);
        if (action == "prepare")
        {
            var job = ReadJob(request);
            Uri url;
            if (job == null || !SupportsSavePrompt(app) || (InstanceExists() && !IsDesktopRunning(app)) ||
                !Uri.TryCreate(job["url"], UriKind.Absolute, out url) || !IsPublicHttpTarget(url))
                return new { ok = true, canTakeOver = false };
            var file = ProbePublicFile(url, ReadLong(request, "size"), ReadString(request, "mime"), job["filename"]);
            if (file == null) return new { ok = true, canTakeOver = false };
            string ticket = Guid.NewGuid().ToString("N");
            job["filename"] = file.Name;
            job["referer"] = "";
            job["prompt"] = "true";
            job["size"] = file.Size.ToString(CultureInfo.InvariantCulture);
            WriteJob(reservations, ticket, job);
            return new { ok = true, canTakeOver = true, savePrompt = true, filename = file.Name, ticket = ticket };
        }
        if (action == "commit" || action == "release")
        {
            string ticket = ReadString(request, "ticket");
            Guid id;
            if (!Guid.TryParseExact(ticket, "N", out id) || ticket != id.ToString("N"))
                return new { ok = false, message = "任务确认编号无效。" };
            string file = Path.Combine(reservations, ticket + ".json");
            string legacy = Path.Combine(data, "browser-reservations", ticket + ".json");
            if (action == "release")
            {
                if (File.Exists(file)) File.Delete(file);
                if (File.Exists(legacy)) File.Delete(legacy);
                return new { ok = true };
            }
            string destination = prompts;
            if (!File.Exists(file) && File.Exists(legacy))
            {
                file = legacy;
                destination = inbox;
            }
            Directory.CreateDirectory(destination);
            // Rename the reserved job once. Repeated commits do not make another job,
            // even if the desktop app has already consumed the first record.
            try { File.Move(file, Path.Combine(destination, ticket + ".json")); }
            catch (IOException)
            {
                if (File.Exists(file)) throw;
            }
            if (!StartDesktop(app))
                return new { ok = false, queued = 1, message = "任务已保留。请关闭旧版 LinkPort，然后打开新版继续。" };
            return new { ok = true, queued = 1 };
        }
        if (action == "enqueue")
        {
            var job = ReadJob(request);
            if (job == null) return new { ok = false, message = "此地址无法作为下载链接发送。" };
            bool prompt = ReadFlag(request, "prompt");
            if (prompt && !SupportsSavePrompt(app))
                return new { ok = false, message = "请升级到 LinkPort 2.0.2，并在新版里重新打开「浏览器接入」。" };
            if (prompt)
            {
                job["prompt"] = "true";
                if (job["filename"].Length == 0)
                    job["filename"] = ProbeSuggestedName(new Uri(job["url"]), job["referer"]);
                long size = ReadLong(request, "size");
                if (size > 0) job["size"] = size.ToString(CultureInfo.InvariantCulture);
            }
            WriteJob(prompt ? prompts : inbox, Guid.NewGuid().ToString("N"), job);
            bool launched = StartDesktop(app);
            return new {
                ok = true, queued = 1, needsAttention = !launched,
                message = launched ? (prompt ? "请在 LinkPort 确认保存位置。" : "任务已交给 LinkPort。") :
                    "任务已保存，请打开新版 LinkPort。"
            };
        }
        if (action == "enqueueMany")
        {
            object value;
            if (request == null || !request.TryGetValue("jobs", out value)) value = null;
            var entries = value as object[];
            if (entries == null || entries.Length < 1 || entries.Length > 100)
                return new { ok = false, message = "请选择本页有效的下载链接。" };
            var jobs = new List<Dictionary<string, string>>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (object entry in entries)
            {
                var job = ReadJob(entry as Dictionary<string, object>);
                if (job == null) return new { ok = false, message = "所选项目包含无效的下载地址。" };
                if (seen.Add(job["url"])) jobs.Add(job);
            }
            int queued = 0;
            foreach (var job in jobs)
            {
                try
                {
                    WriteJob(inbox, Guid.NewGuid().ToString("N"), job);
                    queued++;
                }
                catch (Exception)
                {
                    if (queued > 0) StartDesktop(app);
                    return new { ok = false, queued = queued, message = "仅保存了 " + queued + " 条任务，余下链接请单独重试。" };
                }
            }
            bool launched = StartDesktop(app);
            return new { ok = true, queued = queued, message = launched ? "" : "请手动打开 LinkPort。" };
        }
        return new { ok = false, message = "未知的浏览器操作。" };
    }

    private static object EnqueueTikTok(Dictionary<string, object> request, string app, string inbox, string prompts)
    {
        bool prompt = ReadFlag(request, "prompt");
        if (prompt && !SupportsSavePrompt(app))
            return new { ok = false, code = "invalid", message = "请从新版 LinkPort 重新打开「浏览器接入」。" };
        Uri url;
        var job = ReadTikTokJob(request, out url);
        if (job == null) return new { ok = false, code = "invalid", message = "无效的 TikTok 视频地址或文件名。" };
        string problem = ProbeTikTokFile(url, job["referer"]);
        if (problem == "blocked")
            return new { ok = false, code = problem, message = "TikTok 拒绝访问或要求验证，已停止此批任务。" };
        if (problem != null)
            return new { ok = false, code = problem, message = "视频地址未返回可下载的 MP4。" };

        if (prompt) job["prompt"] = "true";
        WriteJob(prompt ? prompts : inbox, Guid.NewGuid().ToString("N"), job);
        bool launched = StartDesktop(app);
        return new { ok = true, queued = 1,
            message = launched ? (prompt ? "请在 LinkPort 确认保存位置。" : "") : "任务已保存，请打开 LinkPort。" };
    }

    private static Dictionary<string, string> ReadTikTokJob(Dictionary<string, object> request, out Uri url)
    {
        url = null;
        var job = ReadJob(request);
        if (job == null || !Uri.TryCreate(job["url"], UriKind.Absolute, out url) ||
            url.Scheme != Uri.UriSchemeHttps || !IsPublicHttpTarget(url) ||
            !Regex.IsMatch(url.IdnHost, @"(?:^|\.)(?:tiktok\.com|tiktokcdn(?:-us|-eu)?\.com|tiktokv\.com)$",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return null;

        string filename = job["filename"];
        if (!String.Equals(filename, ReadString(request, "filename"), StringComparison.Ordinal) ||
            !filename.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase)) return null;

        Uri referer;
        string source = ReadString(request, "referer");
        if (ContainsControl(source) || !Uri.TryCreate(source, UriKind.Absolute, out referer) ||
            referer.Scheme != Uri.UriSchemeHttps || !referer.IsDefaultPort || referer.UserInfo.Length != 0 ||
            !Regex.IsMatch(referer.IdnHost, @"^(?:(?:www|m)\.)?tiktok\.com$", RegexOptions.IgnoreCase) ||
            !Regex.IsMatch(referer.AbsolutePath, @"^/@[a-z0-9._]+(?:/video/\d{10,25})?/?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
            return null;
        return job;
    }

    private static Dictionary<string, string> ReadJob(Dictionary<string, object> request)
    {
        string raw = ReadString(request, "url");
        Uri url;
        if (String.IsNullOrWhiteSpace(raw) || raw.Length > 8192 || ContainsControl(raw) ||
            !Uri.TryCreate(raw, UriKind.Absolute, out url) || url.UserInfo.Length != 0)
            return null;
        if (url.Scheme != "http" && url.Scheme != "https" && url.Scheme != "ftp" && url.Scheme != "magnet")
            return null;
        if (url.Scheme != "magnet" && url.Host.Length == 0) return null;
        return new Dictionary<string, string> {
            { "url", raw }, { "filename", SafeName(ReadString(request, "filename")) },
            { "referer", ReferrerFor(url, ReadString(request, "referer")) }
        };
    }

    private static string ReferrerFor(Uri url, string source)
    {
        if ((url.Scheme != "http" && url.Scheme != "https") || source.Length > 8192 || ContainsControl(source))
            return "";
        Uri referer;
        if (!Uri.TryCreate(source, UriKind.Absolute, out referer) || referer.UserInfo.Length != 0 ||
            (referer.Scheme != "http" && referer.Scheme != "https") ||
            (referer.Scheme == "https" && url.Scheme == "http")) return "";
        string origin = referer.GetLeftPart(UriPartial.Authority);
        if (String.Equals(origin, url.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase))
            return referer.GetLeftPart(UriPartial.Path);
        return origin + "/";
    }

    private static bool ContainsControl(string value)
    {
        foreach (char character in value)
        {
            if (Char.IsControl(character)) return true;
        }
        return false;
    }

    private static string SafeName(string value)
    {
        value = ReadBaseName(value);
        var name = new StringBuilder(value.Length);
        foreach (char character in value)
        {
            name.Append(Char.IsControl(character) || "<>:\"/\\|?*".IndexOf(character) >= 0 ? '_' : character);
        }
        string result = name.ToString().Trim(' ', '.');
        if (result.Length > 180) result = result.Substring(0, 180).Trim(' ', '.');
        if (Regex.IsMatch(result, @"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)", RegexOptions.IgnoreCase))
            result = "_" + result;
        return result;
    }

    private static string ReadBaseName(string value)
    {
        if (String.IsNullOrEmpty(value)) return "";
        int separator = Math.Max(value.LastIndexOf('/'), value.LastIndexOf('\\'));
        return value.Substring(separator + 1);
    }

    private static string ReadString(Dictionary<string, object> value, string key)
    {
        object field;
        return value != null && value.TryGetValue(key, out field) ? field as string ?? "" : "";
    }

    private static long ReadLong(Dictionary<string, object> value, string key)
    {
        object field;
        long number;
        return value != null && value.TryGetValue(key, out field) &&
            Int64.TryParse(Convert.ToString(field, CultureInfo.InvariantCulture), out number) ? number : 0;
    }

    private static bool ReadFlag(Dictionary<string, object> value, string key)
    {
        object field;
        return value != null && value.TryGetValue(key, out field) && field is bool && (bool)field;
    }

    private sealed class VerifiedFile
    {
        public string Name;
        public long Size;
    }

    private static bool IsPublicHttpTarget(Uri url)
    {
        if ((url.Scheme != Uri.UriSchemeHttp && url.Scheme != Uri.UriSchemeHttps) ||
            !url.IsDefaultPort || url.Fragment.Length != 0 || url.IsLoopback ||
            url.IdnHost.EndsWith(".local", StringComparison.OrdinalIgnoreCase)) return false;
        IPAddress address;
        return IPAddress.TryParse(url.IdnHost.Trim('[', ']'), out address)
            ? IsPublicAddress(address) : url.IdnHost.IndexOf('.') >= 0;
    }

    private static bool IsPublicAddress(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        byte[] bytes = address.GetAddressBytes();
        if (address.AddressFamily == AddressFamily.InterNetworkV6)
        {
            // Public unicast only, excluding special-purpose and documentation ranges.
            return (bytes[0] & 0xe0) == 0x20 &&
                !(bytes[0] == 0x20 && bytes[1] == 0x01 && (bytes[2] < 2 || (bytes[2] == 0x0d && bytes[3] == 0xb8))) &&
                !(bytes[0] == 0x20 && bytes[1] == 0x02) &&
                !(bytes[0] == 0x3f && (bytes[1] & 0xf0) == 0xf0);
        }
        if (address.AddressFamily != AddressFamily.InterNetwork) return false;
        int first = bytes[0], second = bytes[1], third = bytes[2];
        return first != 0 && first != 10 && first != 127 && first < 224 &&
            !(first == 100 && second >= 64 && second <= 127) &&
            !(first == 169 && second == 254) &&
            !(first == 172 && second >= 16 && second <= 31) &&
            !(first == 192 && (second == 168 || (second == 0 && (third == 0 || third == 2)) ||
                (second == 88 && third == 99))) &&
            !(first == 198 && (second == 18 || second == 19 || (second == 51 && third == 100))) &&
            !(first == 203 && second == 0 && third == 113);
    }

    private static IPEndPoint PublicEndpointOnly(ServicePoint service, IPEndPoint remote, int retry)
    {
        // Check the actual connection endpoint so DNS cannot switch to a local address after validation.
        if (remote == null || !IsPublicAddress(remote.Address))
            throw new System.Security.SecurityException("Download verification requires a public network address.");
        return null;
    }

    private static HttpWebRequest CreatePublicRequest(Uri url, string method, int timeout)
    {
        ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
        var request = (HttpWebRequest)WebRequest.Create(url);
        request.Method = method;
        request.AllowAutoRedirect = false;
        request.Proxy = null;
        request.UseDefaultCredentials = false;
        request.KeepAlive = false;
        request.Timeout = timeout;
        request.ReadWriteTimeout = timeout;
        request.MaximumResponseHeadersLength = 16;
        request.Headers[HttpRequestHeader.AcceptEncoding] = "identity";
        request.ServicePoint.BindIPEndPointDelegate = PublicEndpointOnly;
        return request;
    }

    private static string ProbeTikTokFile(Uri url, string referer)
    {
        const int timeout = 4200;
        const int sampleBytes = 512;
        var clock = Stopwatch.StartNew();
        var request = CreatePublicRequest(url, "GET", timeout);
        request.UserAgent = "aria2/1.37.0";
        request.Referer = referer;
        request.AddRange(0, sampleBytes - 1);
        try
        {
            using (var response = (HttpWebResponse)request.GetResponse())
            {
                string problem = StatusTikTokFile((int)response.StatusCode, response.Headers[HttpResponseHeader.Location],
                    response.Headers["Content-Range"]);
                if (problem != null) return problem;

                using (Stream stream = response.GetResponseStream())
                {
                    if (stream == null) return "unavailable";
                    var bytes = new byte[sampleBytes];
                    int count = 0;
                    while (count < bytes.Length)
                    {
                        int remaining = timeout - (int)clock.ElapsedMilliseconds;
                        if (remaining <= 0) return "unavailable";
                        if (stream.CanTimeout) stream.ReadTimeout = remaining;
                        int read = stream.Read(bytes, count, bytes.Length - count);
                        if (read == 0) break;
                        count += read;
                        if (HasMp4Header(bytes, count)) return null;
                    }
                    string prefix = Encoding.UTF8.GetString(bytes, 0, count);
                    return Regex.IsMatch(prefix, @"(?:captcha|verify to continue|sign in to continue|log in to continue|请完成验证|请登录)",
                        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant) ? "blocked" : "unavailable";
                }
            }
        }
        catch (WebException error)
        {
            var response = error.Response as HttpWebResponse;
            if (response == null) return "unavailable";
            using (response) return StatusTikTokFile((int)response.StatusCode, response.Headers[HttpResponseHeader.Location],
                response.Headers["Content-Range"]) ?? "unavailable";
        }
        catch (IOException) { return "unavailable"; }
        catch (System.Security.SecurityException) { return "unavailable"; }
        finally { request.Abort(); }
    }

    private static string StatusTikTokFile(int status, string location, string range)
    {
        if (status == 401 || status == 403 || status == 429 ||
            (status >= 300 && status < 400 && Regex.IsMatch(location ?? "",
                @"(?:^|/)(?:login|verify|captcha)(?:[/#?]|$)", RegexOptions.IgnoreCase))) return "blocked";
        if (status == 200) return null;
        if (status == 206 && Regex.IsMatch(range ?? "", @"^bytes\s+0-\d+/(?:\d+|\*)$",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return null;
        return "unavailable";
    }

    private static bool HasMp4Header(byte[] bytes, int count)
    {
        if (count < 16 || bytes[4] != 'f' || bytes[5] != 't' || bytes[6] != 'y' || bytes[7] != 'p') return false;
        uint size = (uint)bytes[0] << 24 | (uint)bytes[1] << 16 | (uint)bytes[2] << 8 | bytes[3];
        if (size < 16 || size > count || size % 4 != 0) return false;
        // Read the major and compatible brands, omitting the minor version word.
        for (int offset = 8; offset < size; offset += offset == 8 ? 8 : 4)
        {
            string brand = Encoding.ASCII.GetString(bytes, offset, 4);
            if (brand == "isom" || brand == "mp41" || brand == "mp42" || brand == "avc1" || brand == "M4V " ||
                (brand.StartsWith("iso", StringComparison.Ordinal) && brand[3] >= '2' && brand[3] <= '9')) return true;
        }
        return false;
    }

    private static string ProbeSuggestedName(Uri url, string referer)
    {
        if (url.Scheme != Uri.UriSchemeHttp && url.Scheme != Uri.UriSchemeHttps) return "";
        url = new UriBuilder(url) { Fragment = "" }.Uri;
        var clock = Stopwatch.StartNew();
        for (int hop = 0; hop < 4 && IsPublicHttpTarget(url); hop++)
        {
            int remaining = 3000 - (int)clock.ElapsedMilliseconds;
            if (remaining <= 0) break;
            try
            {
                var request = CreatePublicRequest(url, "HEAD", remaining);
                request.UserAgent = "aria2/1.37.0";
                request.Referer = ReferrerFor(url, referer);
                using (var response = (HttpWebResponse)request.GetResponse())
                {
                    int status = (int)response.StatusCode;
                    if (status >= 200 && status < 300)
                    {
                        string name = DispositionFileName(response.Headers["Content-Disposition"] ?? "");
                        if (name.Length != 0) return name;
                        return SafeName(Uri.UnescapeDataString(url.AbsolutePath.Substring(url.AbsolutePath.LastIndexOf('/') + 1)));
                    }
                    string location = response.Headers["Location"];
                    Uri next;
                    if (status < 300 || status >= 400 || String.IsNullOrWhiteSpace(location) ||
                        !Uri.TryCreate(url, location, out next) || next.UserInfo.Length != 0 ||
                        (url.Scheme == Uri.UriSchemeHttps && next.Scheme != Uri.UriSchemeHttps))
                        break;
                    url = new UriBuilder(next) { Fragment = "" }.Uri;
                }
            }
            catch (WebException error)
            {
                if (error.Response != null) error.Response.Dispose();
                break;
            }
            catch (System.Security.SecurityException) { break; }
        }
        return "";
    }

    private static VerifiedFile ProbePublicFile(Uri url, long expectedSize, string expectedMime, string suggestedName)
    {
        const int maxProbeMs = 3400;
        const int sampleBytes = 256;
        var clock = Stopwatch.StartNew();
        expectedMime = Mime(expectedMime);
        for (int attempt = 0; attempt < 2; attempt++)
        {
            bool useRange = attempt != 0;
            int remaining = maxProbeMs - (int)clock.ElapsedMilliseconds;
            if (remaining <= 0) return null;
            var request = CreatePublicRequest(url, useRange ? "GET" : "HEAD", remaining);
            if (useRange) request.AddRange(0, sampleBytes - 1);
            try
            {
                using (var response = (HttpWebResponse)request.GetResponse())
                {
                    if (response.StatusCode != HttpStatusCode.OK && (!useRange || response.StatusCode != HttpStatusCode.PartialContent))
                        return null;
                    string type = Mime(response.ContentType);
                    if (type == "text/html" || type == "application/xhtml+xml" || type == "application/json" ||
                        type == "text/json" || type.EndsWith("+json", StringComparison.Ordinal)) return null;
                    if (expectedMime.Length != 0 && expectedMime != "application/octet-stream" && type.Length != 0 &&
                        type != "application/octet-stream" && expectedMime != type) return null;
                    string disposition = response.Headers["Content-Disposition"] ?? "";
                    bool attachment = Regex.IsMatch(disposition, @"^\s*attachment(?:\s*;|\s*$)", RegexOptions.IgnoreCase);
                    string leaf = SafeName(Uri.UnescapeDataString(url.AbsolutePath.Substring(url.AbsolutePath.LastIndexOf('/') + 1)));
                    if (!attachment && !IsFileName(leaf) && !IsFileName(suggestedName))
                        return null;
                    long size = response.ContentLength;
                    if (response.StatusCode == HttpStatusCode.PartialContent)
                    {
                        Match range = Regex.Match(response.Headers["Content-Range"] ?? "",
                            @"^bytes\s+0-(\d+)/(\d+)$", RegexOptions.IgnoreCase);
                        long end;
                        if (!range.Success || !Int64.TryParse(range.Groups[1].Value, out end) || end >= sampleBytes ||
                            !Int64.TryParse(range.Groups[2].Value, out size) || end >= size)
                            return null;
                    }
                    if (!useRange && (size <= 0 || type.Length == 0)) continue;
                    if (size <= 0 || (expectedSize > 0 && expectedSize != size)) return null;
                    if (useRange && LooksLikeHtml(response, sampleBytes, maxProbeMs - (int)clock.ElapsedMilliseconds)) return null;
                    string name = suggestedName;
                    if (name.Length == 0) name = DispositionFileName(disposition);
                    if (name.Length == 0) name = leaf;
                    return new VerifiedFile { Name = name.Length == 0 ? "download" : name, Size = size };
                }
            }
            catch (WebException error)
            {
                var response = error.Response as HttpWebResponse;
                if (response == null) return null;
                using (response)
                {
                    if (useRange || (response.StatusCode != HttpStatusCode.MethodNotAllowed &&
                        response.StatusCode != HttpStatusCode.NotImplemented && response.StatusCode != HttpStatusCode.Forbidden))
                        return null;
                    // Some URLs are signed for GET only or the host does not implement HEAD.
                }
            }
            catch (IOException) { return null; }
            catch (System.Security.SecurityException) { return null; }
        }
        return null;
    }

    private static bool IsFileName(string value)
    {
        return Regex.IsMatch(value,
            @"\.(?:zip|7z|rar|tar|gz|xz|bz2|pdf|iso|msi|exe|dmg|apk|mp4|mkv|m4a|mov|webm|mp3|aac|wav|flac|png|jpe?g|webp|gif|docx?|xlsx?|pptx?|csv|txt|epub|torrent)$",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }

    private static bool LooksLikeHtml(HttpWebResponse response, int sampleBytes, int remaining)
    {
        if (remaining <= 0) return true;
        using (Stream stream = response.GetResponseStream())
        {
            if (stream == null) return true;
            if (stream.CanTimeout) stream.ReadTimeout = remaining;
            var bytes = new byte[sampleBytes];
            int count = stream.Read(bytes, 0, bytes.Length);
            string text = Encoding.UTF8.GetString(bytes, 0, count).TrimStart('\ufeff', ' ', '\t', '\r', '\n');
            return count == 0 || Regex.IsMatch(text, @"^<(?:!doctype\s+html|html\b|head\b|body\b|title\b|script\b)",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }
    }

    private static string DispositionFileName(string disposition)
    {
        Match extended = Regex.Match(disposition, @"(?:^|;)\s*filename\*\s*=\s*utf-8'[^']*'([^;]+)", RegexOptions.IgnoreCase);
        if (extended.Success)
        {
            string name = SafeName(Uri.UnescapeDataString(extended.Groups[1].Value.Trim(' ', '"')));
            if (name.Length != 0) return name;
        }
        Match filename = Regex.Match(disposition, @"(?:^|;)\s*filename\s*=\s*(?:""([^""]*)""|([^;]*))", RegexOptions.IgnoreCase);
        return filename.Success ? SafeName(filename.Groups[1].Success ? filename.Groups[1].Value : filename.Groups[2].Value) : "";
    }

    private static string Mime(string value)
    {
        return (value ?? "").Split(';')[0].Trim().ToLowerInvariant();
    }

    private static bool IsDesktopRunning(string app)
    {
        foreach (var process in Process.GetProcessesByName("LinkPort"))
        {
            using (process)
            {
                try
                {
                    if (String.Equals(process.MainModule.FileName, app, StringComparison.OrdinalIgnoreCase)) return true;
                }
                catch (System.ComponentModel.Win32Exception) { }
                catch (InvalidOperationException) { }
            }
        }
        return false;
    }

    private static bool SupportsSavePrompt(string app)
    {
        FileVersionInfo version = FileVersionInfo.GetVersionInfo(app);
        return new Version(version.FileMajorPart, version.FileMinorPart, version.FileBuildPart, version.FilePrivatePart) >= FirstPromptVersion;
    }

    private static bool InstanceExists()
    {
        try { using (var instance = Mutex.OpenExisting(InstanceMutex)) return true; }
        catch (WaitHandleCannotBeOpenedException) { return false; }
        catch (UnauthorizedAccessException) { return true; }
    }

    private static bool StartDesktop(string app)
    {
        try
        {
            if (IsDesktopRunning(app)) return true;
            if (InstanceExists()) return false;
            using (Process process = Process.Start(new ProcessStartInfo(app, "--browser-inbox")
            {
                UseShellExecute = false,
                WorkingDirectory = Path.GetDirectoryName(app)
            })) return process != null;
        }
        catch (System.ComponentModel.Win32Exception) { return false; }
        catch (InvalidOperationException) { return false; }
    }

    private static void WriteJob(string directory, string id, Dictionary<string, string> job)
    {
        Directory.CreateDirectory(directory);
        string destination = Path.Combine(directory, id + ".json");
        WriteAtomic(destination, Json.Serialize(job), false);
    }

    private static void WriteAtomic(string path, string contents, bool replace)
    {
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            var bytes = Utf8.GetBytes(contents);
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            if (replace && File.Exists(path)) File.Replace(temporary, path, null);
            else File.Move(temporary, path);
        }
        finally
        {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
    }

    private static void Register(string executable, string data)
    {
        if (!File.Exists(Path.Combine(Path.GetDirectoryName(executable), "LinkPort.exe")))
            throw new FileNotFoundException("Could not find LinkPort.exe.");
        string folder = Path.Combine(data, "browser");
        Directory.CreateDirectory(folder);
        string manifest = Path.Combine(folder, Host + ".json");
        WriteAtomic(manifest, Json.Serialize(new {
            name = Host, description = "LinkPort browser connection", path = executable,
            type = "stdio", allowed_origins = new[] { Origin, CombinedOrigin }
        }), true);
        string[] paths = {
            @"Software\Google\Chrome\NativeMessagingHosts\",
            @"Software\Microsoft\Edge\NativeMessagingHosts\"
        };
        foreach (string prefix in paths)
        {
            using (var key = Registry.CurrentUser.CreateSubKey(prefix + Host))
            {
                key.SetValue("", manifest, RegistryValueKind.String);
            }
        }
    }
}
