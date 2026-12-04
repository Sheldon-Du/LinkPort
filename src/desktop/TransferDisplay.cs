using System;
using System.Globalization;

internal static class TransferDisplay
{
    public static string State(MagnetTask task)
    {
        switch (task.State)
        {
            case "active": return task.Protocol == "BT" && task.TotalBytes == 0 ? "正在寻找节点" : "下载中";
            case "waiting": return "排队";
            case "paused": return "已暂停";
            case "complete": return "已完成";
            case "error": return "下载失败";
            default: return task.State;
        }
    }

    public static string Bytes(long value)
    {
        string[] units = { "B", "KB", "MB", "GB", "TB" };
        double amount = Math.Max(0, value);
        int unit = 0;
        while (amount >= 1024 && unit < units.Length - 1) { amount /= 1024; unit++; }
        return amount.ToString(unit == 0 ? "0" : "0.#", CultureInfo.CurrentCulture) + " " + units[unit];
    }

    public static string Speed(long bytesPerSecond)
    {
        return Bytes(bytesPerSecond) + "/s";
    }

    public static string Eta(MagnetTask task)
    {
        if (task.State != "active" || task.DownloadRate <= 0 || task.TotalBytes <= 0 ||
            task.CompletedBytes >= task.TotalBytes) return "—";
        double seconds = Math.Ceiling((task.TotalBytes - (double)task.CompletedBytes) / task.DownloadRate);
        if (seconds >= 100 * 3600) return "超过 99 小时";
        TimeSpan time = TimeSpan.FromSeconds(seconds);
        return seconds < 3600 ? time.ToString(@"m\:ss", CultureInfo.InvariantCulture) :
            String.Format(CultureInfo.InvariantCulture, "{0}:{1:00}:{2:00}", (int)time.TotalHours, time.Minutes, time.Seconds);
    }
}
