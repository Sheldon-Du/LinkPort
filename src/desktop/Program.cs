using System;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("LinkPort 下载管理器")]
[assembly: AssemblyProduct("LinkPort")]
[assembly: AssemblyDescription("Windows HTTP、FTP 与 BitTorrent 磁力下载工具")]
[assembly: AssemblyVersion("2.0.7.0")]
[assembly: AssemblyFileVersion("2.0.7.0")]

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        bool first;
        using (var instance = new Mutex(true, "Local\\LinkPort.DownloadCenter", out first))
        {
            if (!first)
            {
                if (Array.IndexOf(args, "--browser-inbox") >= 0) return;
                MessageBox.Show("LinkPort 已经打开。", "LinkPort 下载管理器", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try
            {
                bool startInTray = Array.IndexOf(args, "--browser-inbox") >= 0;
                using (var window = new MainForm(new DownloadBackend(), startInTray)) Application.Run(window);
            }
            catch (Exception error)
            {
                MessageBox.Show(error.Message, "无法启动 LinkPort", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally { instance.ReleaseMutex(); }
        }
    }
}
