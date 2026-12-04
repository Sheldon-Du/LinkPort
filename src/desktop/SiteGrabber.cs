using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

public sealed class SiteCrawlResult
{
    public readonly List<string> Files = new List<string>();
    public int PagesVisited;
    public int FailedPages;
    public bool Limited;
    public string FirstError;
}

public static class SiteGrabber
{
    public const string DefaultTypes = "zip, 7z, rar, pdf, mp4, mp3, m4a, webm, epub, iso, exe, torrent";
    private const int MaxPages = 24;
    private const int MaxFiles = 500;
    private const int MaxDocumentBytes = 1024 * 1024;
    private static readonly HashSet<string> PageTypes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "", "htm", "html", "xhtml", "shtml", "asp", "aspx", "jsp", "jspx", "php", "cgi", "cfm", "pl"
    };
    private static readonly Regex Tags = new Regex(
        @"<!--.*?(?:-->|\z)|<(?<ignore>script|style|template|title|textarea|iframe|xmp)(?=[\s/>])[^>]*>.*?(?:</\k<ignore>\s*>|\z)|<(?<tag>a|area|base|img|video|audio|source)(?=[\s/>])(?<attributes>(?:[^""'<>]|""[^""]*""|'[^']*')*)>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));
    private static readonly Regex Attributes = new Regex(
        @"(?<key>[A-Za-z0-9_:\-]+)(?:\s*=\s*(?:""(?<value>[^""]*)""|'(?<value>[^']*)'|(?<value>[^\s>]+)))?",
        RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));

    public static async Task<SiteCrawlResult> ScanAsync(string url, string fileTypes, int depth,
        CancellationToken cancellation, IProgress<string> progress = null)
    {
        Uri origin;
        if (!Uri.TryCreate((url ?? "").Trim(), UriKind.Absolute, out origin) || !IsWebUri(origin))
            throw new ArgumentException("请输入完整的 HTTP 或 HTTPS 网页地址。");
        if (origin.IdnHost.Equals("douyin.com", StringComparison.OrdinalIgnoreCase) ||
            origin.IdnHost.EndsWith(".douyin.com", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("请在 Chrome 或 Edge 打开并播放抖音视频，再在 LinkPort 扩展里点「识别当前抖音视频」。");
        if (depth < 0 || depth > 2) throw new ArgumentOutOfRangeException("depth");
        string typeInput = String.IsNullOrWhiteSpace(fileTypes) ? DefaultTypes : fileTypes;
        string[] extensions = Regex.Split(typeInput, @"[\s,;，；]+")
            .Where(token => token.Length > 0).Select(token => token == "*" ? token : token.TrimStart('*', '.')).ToArray();
        if (extensions.Length == 0 || extensions.Any(token => token != "*" && !Regex.IsMatch(token, @"^[a-zA-Z0-9]{1,16}$")))
            throw new ArgumentException("请输入用逗号分隔的文件扩展名，例如 zip, mp4, pdf。");
        var types = new HashSet<string>(extensions, StringComparer.OrdinalIgnoreCase);
        var queue = new Queue<Tuple<Uri, int>>();
        var discoveredPages = new HashSet<string>(StringComparer.Ordinal);
        var discoveredFiles = new HashSet<string>(StringComparer.Ordinal);
        var result = new SiteCrawlResult();
        origin = WithoutFragment(origin);
        AddPage(origin, 0, queue, discoveredPages);
        using (var lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellation))
        using (var handler = new HttpClientHandler
        {
            AllowAutoRedirect = false, UseCookies = false, UseDefaultCredentials = false,
            AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate
        })
        using (var client = new HttpClient(handler))
        {
            lifetime.CancelAfter(TimeSpan.FromSeconds(55));
            client.DefaultRequestHeaders.UserAgent.ParseAdd("LinkPort/2.0");
            client.DefaultRequestHeaders.Accept.ParseAdd("text/html, application/xhtml+xml;q=0.9");
            while (queue.Count > 0 && result.PagesVisited < MaxPages && result.Files.Count < MaxFiles &&
                !lifetime.IsCancellationRequested)
            {
                var item = queue.Dequeue();
                result.PagesVisited++;
                if (progress != null) progress.Report(String.Format("已检查 {0} 页，找到 {1} 个链接。",
                    result.PagesVisited, result.Files.Count));
                using (var pageTimeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token))
                {
                    pageTimeout.CancelAfter(TimeSpan.FromSeconds(12));
                    try
                    {
                        var page = await ReadPageAsync(client, origin, item.Item1, pageTimeout.Token).ConfigureAwait(false);
                        if (page.Truncated) result.Limited = true;
                        FindLinks(page.Uri, page.Html, origin, types, item.Item2, depth, queue,
                            discoveredPages, discoveredFiles, result);
                    }
                    catch (OperationCanceledException)
                    {
                        if (!lifetime.IsCancellationRequested) RecordFailure(result, "页面响应超时。");
                    }
                    catch (HttpRequestException error) { RecordFailure(result, error.Message); }
                    catch (IOException error) { RecordFailure(result, error.Message); }
                    catch (RegexMatchTimeoutException) { RecordFailure(result, "页面内容无法在限定时间内解析。"); }
                }
            }
            result.Limited |= queue.Count > 0 || result.Files.Count >= MaxFiles || lifetime.IsCancellationRequested;
        }
        return result;
    }

    private sealed class Page
    {
        public Uri Uri;
        public string Html;
        public bool Truncated;
    }

    private static async Task<Page> ReadPageAsync(HttpClient client, Uri origin, Uri page, CancellationToken signal)
    {
        for (int redirect = 0; redirect <= 4; redirect++)
        {
            using (var response = await client.GetAsync(page, HttpCompletionOption.ResponseHeadersRead, signal).ConfigureAwait(false))
            {
                int status = (int)response.StatusCode;
                if (status >= 300 && status <= 399 && response.Headers.Location != null)
                {
                    Uri next;
                    if (!Uri.TryCreate(page, response.Headers.Location.OriginalString, out next) ||
                        !IsWebUri(next) || !SameOrigin(origin, next))
                        throw new IOException("网页跳转到了其他站点。请直接输入目标网页的地址。");
                    page = WithoutFragment(next);
                    continue;
                }
                response.EnsureSuccessStatusCode();
                var header = response.Content.Headers.ContentType;
                if (header != null &&
                    !String.Equals(header.MediaType, "text/html", StringComparison.OrdinalIgnoreCase) &&
                    !String.Equals(header.MediaType, "application/xhtml+xml", StringComparison.OrdinalIgnoreCase))
                    return new Page { Uri = page, Html = "" };
                using (var content = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                using (var bytes = new MemoryStream())
                {
                    var buffer = new byte[16384];
                    // Cancel the response stream as well as the asynchronous read on older Framework versions.
                    using (signal.Register(() => content.Dispose()))
                    {
                        try
                        {
                            while (bytes.Length <= MaxDocumentBytes)
                            {
                                int count = await content.ReadAsync(buffer, 0,
                                    Math.Min(buffer.Length, MaxDocumentBytes + 1 - (int)bytes.Length), signal).ConfigureAwait(false);
                                if (count == 0) break;
                                bytes.Write(buffer, 0, count);
                            }
                        }
                        catch (IOException) { signal.ThrowIfCancellationRequested(); throw; }
                        catch (ObjectDisposedException) { signal.ThrowIfCancellationRequested(); throw; }
                    }
                    var encoding = Encoding.UTF8;
                    if (header != null && !String.IsNullOrWhiteSpace(header.CharSet))
                    {
                        try { encoding = Encoding.GetEncoding(header.CharSet.Trim('"')); }
                        catch (ArgumentException) { }
                    }
                    bool truncated = bytes.Length > MaxDocumentBytes;
                    if (truncated) bytes.SetLength(MaxDocumentBytes);
                    bytes.Position = 0;
                    using (var reader = new StreamReader(bytes, encoding, true))
                        return new Page { Uri = page, Html = reader.ReadToEnd(), Truncated = truncated };
                }
            }
        }
        throw new IOException("网页重定向次数过多。");
    }

    private static void FindLinks(Uri page, string html, Uri origin, HashSet<string> types, int currentDepth,
        int maxDepth, Queue<Tuple<Uri, int>> queue, HashSet<string> pages, HashSet<string> files, SiteCrawlResult result)
    {
        var tags = Tags.Matches(html).Cast<Match>().Where(match => match.Groups["tag"].Success).ToList();
        Uri baseUri = page;
        var baseTag = tags.FirstOrDefault(tag => tag.Groups["tag"].Value.Equals("base", StringComparison.OrdinalIgnoreCase) &&
            ParseAttributes(tag).ContainsKey("href"));
        if (baseTag != null)
        {
            string href;
            Uri parsed;
            if (ParseAttributes(baseTag).TryGetValue("href", out href) && TryLink(page, href, out parsed))
                baseUri = parsed;
        }
        foreach (Match tag in tags)
        {
            if (result.Files.Count == MaxFiles) break;
            string tagName = tag.Groups["tag"].Value.ToLowerInvariant();
            if (tagName == "base") continue;
            bool anchor = tagName == "a" || tagName == "area";
            var attributes = ParseAttributes(tag);
            string attribute;
            Uri link;
            if (!attributes.TryGetValue(anchor ? "href" : "src", out attribute) || !TryLink(baseUri, attribute, out link) ||
                !SameOrigin(origin, link)) continue;
            string download = null;
            bool explicitDownload = anchor && attributes.TryGetValue("download", out download);
            string ext = Extension(link.AbsolutePath);
            if (explicitDownload && !String.IsNullOrEmpty(download))
            {
                string namedType = Extension(download);
                if (namedType.Length > 0) ext = namedType;
            }
            if (types.Contains(ext) || (types.Contains("*") && (explicitDownload || !PageTypes.Contains(ext))))
            {
                if (files.Add(link.AbsoluteUri)) result.Files.Add(link.AbsoluteUri);
            }
            else if (anchor && !explicitDownload && currentDepth < maxDepth && PageTypes.Contains(ext))
            {
                AddPage(link, currentDepth + 1, queue, pages);
            }
        }
    }

    private static Dictionary<string, string> ParseAttributes(Match tag)
    {
        var attributes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (Match match in Attributes.Matches(tag.Groups["attributes"].Value))
        {
            string key = match.Groups["key"].Value;
            if (!attributes.ContainsKey(key)) attributes.Add(key, WebUtility.HtmlDecode(match.Groups["value"].Value));
        }
        return attributes;
    }

    private static string Extension(string path)
    {
        int slash = Math.Max(path.LastIndexOf('/'), path.LastIndexOf('\\'));
        int dot = path.LastIndexOf('.');
        if (dot <= slash || dot == path.Length - 1) return "";
        string result = path.Substring(dot + 1);
        return Regex.IsMatch(result, @"^[a-zA-Z0-9]{1,16}$") ? result : "";
    }

    private static bool TryLink(Uri page, string link, out Uri clean)
    {
        clean = null;
        if (String.IsNullOrWhiteSpace(link)) return false;
        link = link.Trim();
        if (link.StartsWith("#", StringComparison.Ordinal) || link.Length > 8192 || link.Any(Char.IsControl))
            return false;
        Uri parsed;
        if (!Uri.TryCreate(page, link, out parsed) || !IsWebUri(parsed)) return false;
        clean = WithoutFragment(parsed);
        return true;
    }

    private static bool IsWebUri(Uri uri)
    {
        return (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps) &&
            !String.IsNullOrEmpty(uri.Host) && String.IsNullOrEmpty(uri.UserInfo);
    }

    private static bool SameOrigin(Uri a, Uri b)
    {
        return a.Scheme == b.Scheme && a.Port == b.Port &&
            String.Equals(a.IdnHost, b.IdnHost, StringComparison.OrdinalIgnoreCase);
    }

    private static Uri WithoutFragment(Uri uri)
    {
        return String.IsNullOrEmpty(uri.Fragment) ? uri : new UriBuilder(uri) { Fragment = "" }.Uri;
    }

    private static void AddPage(Uri uri, int depth, Queue<Tuple<Uri, int>> queue, HashSet<string> pages)
    {
        if (pages.Count < MaxPages * 3 && pages.Add(uri.AbsoluteUri)) queue.Enqueue(Tuple.Create(uri, depth));
    }

    private static void RecordFailure(SiteCrawlResult result, string reason)
    {
        result.FailedPages++;
        if (result.FirstError == null) result.FirstError = reason;
    }
}
