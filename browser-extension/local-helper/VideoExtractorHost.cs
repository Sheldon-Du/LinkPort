using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;

internal static class VideoExtractorHost
{
    private static readonly Guid Downloads = new Guid("374DE290-123F-4565-9164-39C4925E467B");

    [DllImport("shell32.dll")]
    private static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);

    private static string DownloadFolder()
    {
        Guid id = Downloads;
        IntPtr pointer;
        if (SHGetKnownFolderPath(ref id, 0, IntPtr.Zero, out pointer) != 0)
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
        try { return Marshal.PtrToStringUni(pointer); }
        finally { Marshal.FreeCoTaskMem(pointer); }
    }

    private static int Main(string[] arguments)
    {
        try
        {
            string directory = AppDomain.CurrentDomain.BaseDirectory;
            string node = File.ReadAllText(Path.Combine(directory, "node-path.txt")).Trim();
            string script = Path.Combine(directory, "host.mjs");
            if (!Path.IsPathRooted(node) || !File.Exists(node) || !File.Exists(script))
                return 1;
            if (arguments.Length == 0 || !arguments[0].StartsWith("chrome-extension://", StringComparison.Ordinal) ||
                arguments[0].IndexOfAny(new char[] { '"', ' ', '\r', '\n' }) >= 0)
                return 1;

            Console.InputEncoding = new UTF8Encoding(false);
            ProcessStartInfo start = new ProcessStartInfo(node);
            start.Arguments = "\"" + script + "\" " + arguments[0];
            start.WorkingDirectory = directory;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.EnvironmentVariables["WEB_VIDEO_EXTRACTOR_DOWNLOADS"] = DownloadFolder();
            start.EnvironmentVariables.Remove("NODE_OPTIONS");
            using (Process child = Process.Start(start))
            {
                Task.Run(async delegate
                {
                    try
                    {
                        Stream input = Console.OpenStandardInput();
                        Stream output = child.StandardInput.BaseStream;
                        byte[] bytes = new byte[16384];
                        int length;
                        while ((length = await input.ReadAsync(bytes, 0, bytes.Length)) > 0)
                        {
                            await output.WriteAsync(bytes, 0, length);
                            await output.FlushAsync();
                        }
                    }
                    catch (IOException) { }
                    catch (ObjectDisposedException) { }
                    finally { try { child.StandardInput.Close(); } catch { } }
                });
                Task errors = child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
                child.StandardOutput.BaseStream.CopyTo(Console.OpenStandardOutput());
                child.WaitForExit();
                errors.GetAwaiter().GetResult();
                return child.ExitCode;
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
