using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

class InstallerException : Exception {
    public InstallerException(string message) : base(message) {}
}

class CancelledException : Exception {}

class StopException : Exception {}

class RuntimeInfo {
    public string Version;
    public string File;
    public string Sha256;
    public string DirName;
}

class InstallPlan {
    public string Node;
    public string AppRoot;
}

class ProgressForm : Form {
    private Label label;
    private ProgressBar bar;
    private readonly object cancelLock = new object();
    private Action cancelAction;
    private volatile bool cancelled;
    private volatile bool finished;

    public ProgressForm() {
        Text = "Agent Hub";
        ClientSize = new Size(420, 110);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        label = new Label();
        label.AutoSize = false;
        label.Location = new Point(16, 18);
        label.Size = new Size(388, 24);
        label.Text = "Starting Agent Hub…";
        Controls.Add(label);
        bar = new ProgressBar();
        bar.Location = new Point(16, 52);
        bar.Size = new Size(388, 24);
        bar.Style = ProgressBarStyle.Marquee;
        Controls.Add(bar);
    }

    public bool WasCancelled {
        get { return cancelled; }
    }

    public void SetCancelAction(Action action) {
        bool invokeNow = false;
        lock (cancelLock) {
            cancelAction = action;
            if (cancelled && action != null) invokeNow = true;
        }
        if (invokeNow) {
            try { action(); } catch {}
        }
    }

    private void TriggerCancel() {
        cancelled = true;
        Action action;
        lock (cancelLock) {
            action = cancelAction;
        }
        if (action != null) {
            try { action(); } catch {}
        }
    }

    public void SetProgress(string text, int percent) {
        if (IsDisposed || !IsHandleCreated) return;
        if (InvokeRequired) {
            try {
                BeginInvoke(new Action<string, int>(SetProgress), new object[] { text, percent });
            } catch {}
            return;
        }
        if (IsDisposed || cancelled) return;
        if (label != null && !label.IsDisposed) label.Text = text;
        if (bar != null && !bar.IsDisposed) {
            if (percent < 0) {
                bar.Style = ProgressBarStyle.Marquee;
            } else {
                int value = percent;
                if (value < 0) value = 0;
                if (value > 100) value = 100;
                bar.Style = ProgressBarStyle.Continuous;
                bar.Value = value;
            }
        }
    }

    public void MarkDone() {
        finished = true;
        try {
            if (IsDisposed) return;
            if (IsHandleCreated) BeginInvoke(new Action(CloseWhenDone));
        } catch {}
    }

    protected override void OnShown(EventArgs e) {
        base.OnShown(e);
        if (finished && !IsDisposed) BeginInvoke(new Action(CloseWhenDone));
    }

    private void CloseWhenDone() {
        finished = true;
        if (!IsDisposed) Close();
    }

    protected override void OnFormClosing(FormClosingEventArgs e) {
        if (!finished) {
            TriggerCancel();
            if (e.CloseReason == CloseReason.UserClosing) {
                if (label != null && !label.IsDisposed) label.Text = "Cancelling…";
                if (bar != null && !bar.IsDisposed) bar.Style = ProgressBarStyle.Marquee;
                e.Cancel = true;
            }
        }
        base.OnFormClosing(e);
    }
}

static class AgentHub {
    const int StdInputHandle = -10;
    const int StdOutputHandle = -11;
    const int StdErrorHandle = -12;
    const int AttachParentProcess = -1;
    const ushort ImageFileMachineAmd64 = 0x8664;
    const ushort ImageFileMachineArm64 = 0xAA64;

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AttachConsole(int dwProcessId);

    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll")]
    static extern uint GetFileType(IntPtr hFile);

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsWow64Process2(IntPtr hProcess, out ushort pProcessMachine, out ushort pNativeMachine);

    // Quote using the Windows CommandLineToArgvW escaping rules, without cmd.exe.
    static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') {
                slashes++;
                continue;
            }
            result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
            result.Append(c);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    static bool Valid(string root) {
        try {
            if (String.IsNullOrEmpty(root)) return false;
            string manifest = Path.Combine(root, "package.json");
            string entry = Path.Combine(root, "bin", "updater.js");
            if (!File.Exists(entry) || !File.Exists(manifest)) return false;
            foreach (string path in new string[] { root, Path.Combine(root, "bin"), entry, manifest })
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return false;
            return File.ReadAllText(manifest).Contains("\"name\": \"agent-hub\"");
        } catch {
            return false;
        }
    }

    static bool StreamRedirected(int handle) {
        IntPtr h = GetStdHandle(handle);
        uint type = GetFileType(h);
        return type == 1 || type == 3;
    }

    // A terminal shows bytes in its own code page, which is not UTF-8 on most Windows computers.
    static Encoding TerminalEncoding() {
        try {
            Encoding encoding = Console.OutputEncoding;
            if (encoding.CodePage != 65001) return encoding;
        } catch {}
        return new UTF8Encoding(false);
    }

    static StreamWriter OpenConsoleWriter(bool error, Encoding encoding) {
        Stream stream = error ? Console.OpenStandardError() : Console.OpenStandardOutput();
        return new StreamWriter(stream, encoding) { AutoFlush = true };
    }

    static void AttachParentConsole() {
        bool outRedirected = StreamRedirected(StdOutputHandle);
        bool errRedirected = StreamRedirected(StdErrorHandle);
        bool attached = !(outRedirected && errRedirected) && AttachConsole(AttachParentProcess);
        // Files and pipes get UTF-8, exactly as Node.js writes it.
        Encoding utf8 = new UTF8Encoding(false);
        try {
            if (outRedirected) Console.SetOut(OpenConsoleWriter(false, utf8));
            else if (attached) Console.SetOut(OpenConsoleWriter(false, TerminalEncoding()));
        } catch {}
        try {
            if (errRedirected) Console.SetError(OpenConsoleWriter(true, utf8));
            else if (attached) Console.SetError(OpenConsoleWriter(true, TerminalEncoding()));
        } catch {}
    }

    static string GetHome() {
        string home = Environment.GetEnvironmentVariable("USERPROFILE");
        if (String.IsNullOrEmpty(home))
            home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (String.IsNullOrEmpty(home))
            throw new InstallerException(
                "Agent Hub cannot find your home folder. Set USERPROFILE to your home folder and run the launcher again.");
        return home;
    }

    static string GetArch() {
        try {
            ushort processMachine;
            ushort nativeMachine;
            if (IsWow64Process2(GetCurrentProcess(), out processMachine, out nativeMachine)) {
                if (nativeMachine == ImageFileMachineArm64) return "arm64";
                if (nativeMachine == ImageFileMachineAmd64) return "x64";
            }
        } catch {}
        string value = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITEW6432");
        if (String.IsNullOrEmpty(value))
            value = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE");
        if (String.Equals(value, "AMD64", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(value, "x64", StringComparison.OrdinalIgnoreCase))
            return "x64";
        if (String.Equals(value, "ARM64", StringComparison.OrdinalIgnoreCase))
            return "arm64";
        throw new InstallerException(
            "Agent Hub supports 64-bit x64 and ARM64 Windows. This computer reports an unsupported processor architecture.");
    }

    static string FindCheckout(out bool checkout) {
        string envRoot = Environment.GetEnvironmentVariable("AGENT_HUB_ROOT");
        if (!String.IsNullOrEmpty(envRoot)) {
            string full = envRoot;
            try {
                full = Path.GetFullPath(envRoot);
            } catch {}
            if (!Valid(full))
                throw new InstallerException(
                    "AGENT_HUB_ROOT does not contain an Agent Hub checkout. Point it at the agent-hub folder or clear it and run the launcher again.");
            checkout = true;
            return full;
        }
        string folder = AppDomain.CurrentDomain.BaseDirectory;
        if (Valid(folder)) {
            checkout = true;
            return folder;
        }
        string parent = null;
        try {
            parent = Path.GetFullPath(Path.Combine(folder, ".."));
        } catch {}
        if (parent != null && Valid(parent)) {
            checkout = true;
            return parent;
        }
        checkout = false;
        return null;
    }

    static string FindNodeOnPath() {
        string path = Environment.GetEnvironmentVariable("PATH");
        if (String.IsNullOrEmpty(path)) return null;
        foreach (string part in path.Split(';')) {
            string dir = part.Trim().Trim('"');
            if (dir.Length == 0 || !Path.IsPathRooted(dir)) continue;
            string candidate;
            try {
                candidate = Path.Combine(dir, "node.exe");
            } catch {
                continue;
            }
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    static bool NodeIs24(string node) {
        try {
            ProcessStartInfo info = new ProcessStartInfo(node, "--version");
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            using (Process process = Process.Start(info)) {
                if (process == null) return false;
                // Read beside the wait: a program that hangs or writes a lot would otherwise never reach the time limit.
                StringBuilder answer = new StringBuilder();
                process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                    lock (answer) if (answer.Length < 1000) answer.AppendLine(e.Data);
                };
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                // A virus scanner can take several seconds for the first start.
                if (!process.WaitForExit(20000)) {
                    try { process.Kill(); } catch {}
                    return false;
                }
                process.WaitForExit(); // for the last lines
                string output = answer.ToString().Trim();
                if (process.ExitCode != 0) return false;
                if (!output.StartsWith("v", StringComparison.Ordinal)) return false;
                string rest = output.Substring(1);
                int dot = rest.IndexOf('.');
                string majorText = dot >= 0 ? rest.Substring(0, dot) : rest;
                int major;
                if (!Int32.TryParse(majorText, out major)) return false;
                return major >= 24;
            }
        } catch {
            return false;
        }
    }

    static Stream GetResource(string name) {
        Assembly assembly = Assembly.GetExecutingAssembly();
        Stream stream = assembly.GetManifestResourceStream(name);
        if (stream == null) {
            string[] names = assembly.GetManifestResourceNames();
            foreach (string candidate in names) {
                if (candidate == name ||
                    candidate.EndsWith("." + name, StringComparison.OrdinalIgnoreCase)) {
                    stream = assembly.GetManifestResourceStream(candidate);
                    if (stream != null) break;
                }
            }
        }
        if (stream == null)
            throw new InstallerException("The Agent Hub launcher is damaged. Download it again.");
        return stream;
    }

    static void WriteResource(string name, string file) {
        using (Stream input = GetResource(name))
        using (FileStream output = File.Create(file)) {
            byte[] buffer = new byte[81920];
            int read;
            while ((read = input.Read(buffer, 0, buffer.Length)) > 0)
                output.Write(buffer, 0, read);
        }
    }

    static string ReadResourceText(string name) {
        using (Stream input = GetResource(name))
        using (StreamReader reader = new StreamReader(input, Encoding.UTF8)) {
            return reader.ReadToEnd();
        }
    }

    static Dictionary<string, RuntimeInfo> LoadRuntimeInfo() {
        string text = ReadResourceText("nodeRuntime");
        Dictionary<string, RuntimeInfo> map = new Dictionary<string, RuntimeInfo>();
        string[] lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        foreach (string raw in lines) {
            string line = raw.Trim();
            if (line.Length == 0) continue;
            string[] parts = line.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 4)
                throw new InstallerException("The Agent Hub launcher is damaged. Download it again.");
            RuntimeInfo info = new RuntimeInfo();
            info.Version = parts[1];
            info.File = parts[2];
            info.Sha256 = parts[3];
            if (info.File.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
                info.DirName = info.File.Substring(0, info.File.Length - 4);
            else
                info.DirName = info.File;
            map[parts[0]] = info;
        }
        return map;
    }

    static bool IsRuntimeComplete(string nodeExe, string complete, string sha256) {
        try {
            if (!File.Exists(nodeExe) || !File.Exists(complete)) return false;
            return String.Equals(File.ReadAllText(complete).Trim(), sha256,
                StringComparison.OrdinalIgnoreCase);
        } catch {
            return false;
        }
    }

    static string Sha256File(string file) {
        using (FileStream stream = File.OpenRead(file))
        using (SHA256 sha = SHA256.Create()) {
            byte[] digest = sha.ComputeHash(stream);
            return BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();
        }
    }

    static void Report(Action<string, int> progress, Func<bool> isCancelled, string message, int percent) {
        if (isCancelled != null && isCancelled()) throw new CancelledException();
        if (progress != null) progress(message, percent);
    }

    static void CheckCancel(Func<bool> isCancelled) {
        if (isCancelled != null && isCancelled()) throw new CancelledException();
    }

    static void Download(string url, string destination,
        Action<string, int> progress, Func<bool> isCancelled, Action<Action> registerCancel) {
        // Windows 10 has no TLS 1.3 client support, so ask only for the version every target has.
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
        request.UserAgent = "AgentHubLauncher";
        request.AllowAutoRedirect = true;
        request.Timeout = 30000;
        request.ReadWriteTimeout = 30000;
        try {
            IWebProxy proxy = WebRequest.GetSystemWebProxy();
            if (proxy != null) {
                proxy.Credentials = CredentialCache.DefaultCredentials;
                request.Proxy = proxy;
            }
        } catch {}
        if (registerCancel != null) {
            registerCancel(delegate {
                try { request.Abort(); } catch {}
            });
        }
        try {
            HttpWebResponse response;
            try {
                response = (HttpWebResponse)request.GetResponse();
            } catch (WebException) {
                CheckCancel(isCancelled);
                throw DownloadError();
            } catch (IOException) {
                CheckCancel(isCancelled);
                throw DownloadError();
            }
            using (response) {
                if (response.ResponseUri != null &&
                    !String.Equals(response.ResponseUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
                    throw DownloadError();
                Stream input;
                try {
                    input = response.GetResponseStream();
                } catch (WebException) {
                    CheckCancel(isCancelled);
                    throw DownloadError();
                } catch (IOException) {
                    CheckCancel(isCancelled);
                    throw DownloadError();
                }
                if (input == null) throw DownloadError();
                using (input)
                using (FileStream output = OpenDownloadFile(destination)) {
                    CopyDownload(input, output, response.ContentLength, progress, isCancelled);
                }
            }
        } finally {
            if (registerCancel != null) registerCancel(null);
        }
    }

    static void CopyDownload(Stream input, Stream output, long total,
        Action<string, int> progress, Func<bool> isCancelled) {
        long received = 0;
        byte[] buffer = new byte[81920];
        int lastPercent = -2;
        int lastTick = Environment.TickCount;
        while (true) {
            int read;
            try {
                read = input.Read(buffer, 0, buffer.Length);
            } catch (WebException) {
                CheckCancel(isCancelled);
                throw DownloadError();
            } catch (IOException) {
                CheckCancel(isCancelled);
                throw DownloadError();
            }
            if (read <= 0) break;
            CheckCancel(isCancelled);
            try {
                output.Write(buffer, 0, read);
            } catch (IOException) {
                throw WriteError();
            } catch (UnauthorizedAccessException) {
                throw WriteError();
            }
            received += read;
            if (total > 0) {
                int percent = (int)(received * 100L / total);
                if (percent < 0) percent = 0;
                if (percent > 100) percent = 100;
                int now = Environment.TickCount;
                if (percent != lastPercent || unchecked(now - lastTick) >= 100) {
                    lastPercent = percent;
                    lastTick = now;
                    Report(progress, isCancelled, "Downloading Node.js… " + percent + "%", percent);
                }
            } else {
                int now = Environment.TickCount;
                if (lastPercent == -2 || unchecked(now - lastTick) >= 250) {
                    lastPercent = -1;
                    lastTick = now;
                    Report(progress, isCancelled, "Downloading Node.js…", -1);
                }
            }
        }
        CheckCancel(isCancelled);
        if (total > 0 && received != total) throw DownloadError();
        try {
            output.Flush();
        } catch (IOException) {
            throw WriteError();
        }
    }

    static InstallerException DownloadError() {
        return new InstallerException(
            "Agent Hub could not download Node.js. Check your internet connection and proxy settings, then run the launcher again.");
    }

    static InstallerException WriteError() {
        return new InstallerException(
            "Agent Hub cannot write the Node.js download. Check free disk space and folder permissions, then run the launcher again.");
    }

    static InstallerException PermissionError() {
        return new InstallerException(
            "Windows did not let Agent Hub write to your home folder. Move the launcher to your Downloads folder and run it again. If that does not help, check the permissions of the .agent-hub folder.");
    }

    static FileStream OpenDownloadFile(string destination) {
        try {
            return File.Open(destination, FileMode.Create, FileAccess.Write, FileShare.None);
        } catch (IOException) {
            throw WriteError();
        } catch (UnauthorizedAccessException) {
            throw PermissionError();
        }
    }

    // Windows runs a program with reduced rights when its folder is labelled low integrity, as some
    // sandboxes do. It can then create folders but no files, so test a file before doing any work.
    static void CheckHomeWritable(string home) {
        string folder = Path.Combine(home, ".agent-hub");
        if (IsReparsePoint(folder))
            throw new InstallerException(
                "The Agent Hub runtime folder is a link. Remove the link and run the launcher again.");
        string probe = Path.Combine(folder, ".write-test-" + Guid.NewGuid().ToString("N"));
        try {
            Directory.CreateDirectory(folder);
            using (new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1,
                FileOptions.DeleteOnClose)) {}
        } catch (IOException error) {
            throw TranslateException(error, "");
        } catch (UnauthorizedAccessException) {
            throw PermissionError();
        }
    }

    static string ExtendedPath(string path) {
        if (String.IsNullOrEmpty(path)) return path;
        string full = Path.GetFullPath(path);
        if (full.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            full.StartsWith(@"\\.\", StringComparison.Ordinal))
            return full;
        if (full.StartsWith(@"\\", StringComparison.Ordinal))
            return @"\\?\UNC\" + full.Substring(2);
        return @"\\?\" + full;
    }

    static void EnableLongPaths() {
        try {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        } catch {}
    }

    static string ZipRelativePath(ZipArchiveEntry entry) {
        string relative = entry.FullName.Replace('\\', '/');
        if (relative.Length == 0) return relative;
        if (relative.StartsWith("/", StringComparison.Ordinal) || relative.Contains(":") ||
            Path.IsPathRooted(relative))
            throw new InstallerException(
                "The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the launcher again.");
        string[] segments = relative.Split('/');
        foreach (string segment in segments) {
            if (segment == "..")
                throw new InstallerException(
                    "The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the launcher again.");
        }
        return relative;
    }

    static void ExtractZip(string archive, string extractDir, Func<bool> isCancelled) {
        string extractRoot = Path.GetFullPath(extractDir);
        string extractPrefix = extractRoot.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)
            ? extractRoot
            : extractRoot + Path.DirectorySeparatorChar;
        string archiveFull = Path.GetFullPath(archive);
        bool useLongPrefix;
        using (FileStream stream = File.OpenRead(archiveFull))
        using (ZipArchive zip = new ZipArchive(stream, ZipArchiveMode.Read)) {
            int longestRelative = 0;
            foreach (ZipArchiveEntry entry in zip.Entries) {
                CheckCancel(isCancelled);
                string relative = ZipRelativePath(entry);
                if (relative.Length > longestRelative) longestRelative = relative.Length;
            }
            // A 64-character user name plus the deepest Node archive entry can pass MAX_PATH.
            useLongPrefix = extractRoot.Length + 1 + longestRelative + 1 >= 240;
        }
        using (FileStream stream = File.OpenRead(useLongPrefix ? ExtendedPath(archiveFull) : archiveFull))
        using (ZipArchive zip = new ZipArchive(stream, ZipArchiveMode.Read)) {
            foreach (ZipArchiveEntry entry in zip.Entries) {
                CheckCancel(isCancelled);
                string relative = ZipRelativePath(entry);
                if (relative.Length == 0) continue;
                string destination = Path.GetFullPath(Path.Combine(
                    extractRoot, relative.Replace('/', Path.DirectorySeparatorChar)));
                if (!destination.StartsWith(extractPrefix, StringComparison.OrdinalIgnoreCase))
                    throw new InstallerException(
                        "The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the launcher again.");
                if (useLongPrefix) destination = ExtendedPath(destination);
                if (relative.EndsWith("/", StringComparison.Ordinal)) {
                    Directory.CreateDirectory(destination);
                    continue;
                }
                string directory = Path.GetDirectoryName(destination);
                if (!String.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
                using (Stream input = entry.Open())
                using (FileStream output = File.Create(destination)) {
                    byte[] buffer = new byte[81920];
                    int read;
                    while ((read = input.Read(buffer, 0, buffer.Length)) > 0) {
                        CheckCancel(isCancelled);
                        output.Write(buffer, 0, read);
                    }
                }
            }
        }
    }

    static bool IsReparsePoint(string path) {
        try {
            if (!Directory.Exists(path) && !File.Exists(path)) return false;
            return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
        } catch {
            return false;
        }
    }

    static bool IsProcessAlive(int pid) {
        if (pid <= 0) return false;
        try {
            using (Process process = Process.GetProcessById(pid)) {
                try {
                    return !process.HasExited;
                } catch {
                    return true;
                }
            }
        } catch (ArgumentException) {
            return false;
        } catch (InvalidOperationException) {
            return false;
        } catch {
            return true;
        }
    }

    // Seconds since the file was written, or -1 when it has just gone: Windows then gives it a date in the year 1601.
    static double FileAgeSeconds(string path) {
        DateTime written = File.GetLastWriteTimeUtc(path);
        return written.Year < 1980 ? -1 : (DateTime.UtcNow - written).TotalSeconds;
    }

    // Whether a launcher that is gone left this lock.
    static bool IsOldLock(string lockPath) {
        try {
            string owner = File.ReadAllText(lockPath);
            double age = FileAgeSeconds(lockPath);
            int pid;
            bool isGone = Int32.TryParse(owner.Trim(), out pid) && pid > 0 ? !IsProcessAlive(pid) : age >= 5;
            // The owner can finish during these checks, and the next launcher's lock is here then. That one is not old.
            return (isGone || age > 900) && File.ReadAllText(lockPath) == owner;
        } catch {
            return false;
        }
    }

    static bool AcquireRuntimeLock(string lockPath, string nodeExe, string complete, string sha256,
        Func<bool> isCancelled) {
        string selfPid = Process.GetCurrentProcess().Id.ToString();
        byte[] selfBytes = Encoding.ASCII.GetBytes(selfPid + "\n");
        int waited = 0;
        int refused = 0;
        while (true) {
            CheckCancel(isCancelled);
            if (IsRuntimeComplete(nodeExe, complete, sha256)) return false;
            if (IsReparsePoint(lockPath))
                throw new InstallerException(
                    "The Agent Hub runtime folder is a link. Remove the link and run the launcher again.");
            try {
                using (FileStream stream = new FileStream(lockPath, FileMode.CreateNew,
                    FileAccess.Write, FileShare.None)) {
                    stream.Write(selfBytes, 0, selfBytes.Length);
                    stream.Flush();
                }
                return true;
            } catch (Exception error) {
                bool isDenied = error is UnauthorizedAccessException; // also while Windows still removes the file
                if (!isDenied && !(error is IOException)) throw;
                if (!File.Exists(lockPath)) {
                    // Its owner may have removed it just now. After a second, it is the folder that refuses the file.
                    if (refused >= 10) throw;
                    refused++;
                    Thread.Sleep(100);
                    continue;
                }
                if (isDenied) throw;
            }
            refused = 0;
            if (waited < 600 && IsOldLock(lockPath)) {
                waited++;
                ClearOldLock(lockPath);
                continue;
            }
            if (waited >= 600)
                throw new InstallerException(
                    "Another Agent Hub installer is installing Node.js. Wait for it to finish and run the launcher again. " +
                    "If no other launcher is open, delete " + lockPath + " first.");
            waited++;
            Thread.Sleep(500);
        }
    }

    // Only the holder of a second file may remove an old lock, after another look at it. Two launchers could otherwise see
    // the same old lock, and the slower one would remove the new lock of the faster one.
    static void ClearOldLock(string lockPath) {
        string clearPath = lockPath + ".clear";
        try {
            using (new FileStream(clearPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1,
                FileOptions.DeleteOnClose)) {
                if (IsOldLock(lockPath)) File.Delete(lockPath);
            }
        } catch {
            try {
                // One that is over a minute old was left by an installer that was stopped right here.
                if (FileAgeSeconds(clearPath) > 60) File.Delete(clearPath);
            } catch {}
            Thread.Sleep(500);
        }
    }

    static void ReleaseRuntimeLock(string lockPath) {
        string selfPid = Process.GetCurrentProcess().Id.ToString();
        try {
            if (File.Exists(lockPath) && File.ReadAllText(lockPath).Trim() == selfPid)
                File.Delete(lockPath);
        } catch {}
    }

    static void EnsurePrivateRuntime(string home, string arch,
        Action<string, int> progress, Func<bool> isCancelled, Action<Action> registerCancel) {
        Dictionary<string, RuntimeInfo> map = LoadRuntimeInfo();
        string key = "win-" + arch;
        if (!map.ContainsKey(key))
            throw new InstallerException(
                "Agent Hub does not support this Windows architecture. Use the 64-bit x64 or ARM64 launcher.");
        RuntimeInfo info = map[key];
        string hubBase = Path.Combine(home, ".agent-hub");
        string runtimeRoot = Path.Combine(hubBase, "runtime");
        string finalDir = Path.Combine(runtimeRoot, info.DirName);
        string nodeExe = Path.Combine(finalDir, "node.exe");
        string complete = Path.Combine(finalDir, ".complete");
        if (IsReparsePoint(hubBase) || IsReparsePoint(runtimeRoot) || IsReparsePoint(finalDir))
            throw new InstallerException(
                "The Agent Hub runtime folder is a link. Remove the link and run the launcher again.");
        if (IsRuntimeComplete(nodeExe, complete, info.Sha256)) return;
        Directory.CreateDirectory(runtimeRoot);
        string lockPath = Path.Combine(runtimeRoot, ".install.lock");
        bool ownsLock = false;
        string temp = null;
        try {
            ownsLock = AcquireRuntimeLock(lockPath, nodeExe, complete, info.Sha256, isCancelled);
            if (!ownsLock || IsRuntimeComplete(nodeExe, complete, info.Sha256)) return;
            // Only the lock owner writes here, so leftover .tmp-* folders belong to a killed installer.
            try {
                foreach (string leftover in Directory.GetDirectories(runtimeRoot, ".tmp-*")) {
                    if (!IsReparsePoint(leftover)) {
                        try { Directory.Delete(ExtendedPath(leftover), true); } catch {}
                    }
                }
            } catch {}
            for (int attempt = 0; attempt < 10; attempt++) {
                string candidate = Path.Combine(runtimeRoot,
                    ".tmp-" + Guid.NewGuid().ToString("N").Substring(0, 8));
                if (!Directory.Exists(candidate) && !File.Exists(candidate)) {
                    temp = candidate;
                    break;
                }
            }
            if (temp == null)
                throw new InstallerException(
                    "Agent Hub cannot create a temporary folder. Check folder permissions and free disk space, then run the launcher again.");
            Directory.CreateDirectory(temp);
            string archive;
            string local = Environment.GetEnvironmentVariable("AGENT_HUB_NODE_ARCHIVE");
            if (!String.IsNullOrEmpty(local)) {
                if (!File.Exists(local))
                    throw new InstallerException(
                        "The Node.js archive in AGENT_HUB_NODE_ARCHIVE was not found. Check the path or clear the variable and run the launcher again.");
                archive = local;
                Report(progress, isCancelled, "Verifying Node.js…", -1);
            } else {
                Report(progress, isCancelled, "Downloading Node.js… 0%", 0);
                archive = Path.Combine(temp, info.File);
                string url = "https://nodejs.org/dist/v" + info.Version + "/" + info.File;
                try {
                    Download(url, archive, progress, isCancelled, registerCancel);
                } catch (InstallerException) {
                    // A connection that breaks once often works right after.
                    try { File.Delete(archive); } catch {}
                    Download(url, archive, progress, isCancelled, registerCancel);
                }
                Report(progress, isCancelled, "Verifying Node.js…", -1);
            }
            string actual = Sha256File(archive);
            CheckCancel(isCancelled);
            if (!String.Equals(actual, info.Sha256, StringComparison.OrdinalIgnoreCase))
                throw new InstallerException(
                    "The Node.js download checksum did not match. Check your internet connection or proxy, then run the launcher again.");
            Report(progress, isCancelled, "Extracting Node.js…", -1);
            try {
                ExtractZip(archive, temp, isCancelled);
            } catch (InvalidDataException) {
                throw new InstallerException(
                    "The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the launcher again.");
            }
            string inner = Path.Combine(temp, info.DirName);
            if (!Directory.Exists(inner)) {
                string[] directories = Directory.GetDirectories(temp);
                if (directories.Length == 1) inner = directories[0];
                else
                    throw new InstallerException(
                        "The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the launcher again.");
            }
            if (!File.Exists(Path.Combine(inner, "node.exe")))
                throw new InstallerException(
                    "The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the launcher again.");
            CheckCancel(isCancelled);
            File.WriteAllText(Path.Combine(inner, ".complete"), info.Sha256 + "\n");
            if (IsRuntimeComplete(nodeExe, complete, info.Sha256)) return;
            if (IsReparsePoint(finalDir))
                throw new InstallerException(
                    "The Agent Hub runtime folder is a link. Remove the link and run the launcher again.");
            try {
                if (Directory.Exists(finalDir)) Directory.Delete(ExtendedPath(finalDir), true);
                Directory.Move(inner, finalDir);
            } catch (IOException) {
                if (IsRuntimeComplete(nodeExe, complete, info.Sha256)) return;
                throw;
            } catch (UnauthorizedAccessException) {
                if (IsRuntimeComplete(nodeExe, complete, info.Sha256)) return;
                throw;
            }
        } catch (Exception error) {
            if (error is InstallerException || error is CancelledException) throw;
            throw TranslateException(error, "Node.js");
        } finally {
            if (temp != null) {
                try {
                    if (Directory.Exists(temp)) Directory.Delete(ExtendedPath(temp), true);
                } catch {}
            }
            if (ownsLock) ReleaseRuntimeLock(lockPath);
        }
    }

    static Exception TranslateException(Exception error, string what) {
        if (error is InstallerException || error is CancelledException || error is StopException)
            return error;
        if (error is WebException)
            return new InstallerException(
                "Agent Hub could not download " + what +
                ". Check your internet connection and proxy settings, then run the launcher again.");
        if (error is UnauthorizedAccessException)
            return new InstallerException(
                "Agent Hub cannot write its files. Check folder permissions and free disk space, then run the launcher again.");
        if (error is IOException)
            return new InstallerException(
                "Agent Hub cannot read or write its files. Check free disk space and folder permissions, then run the launcher again.");
        if (error is InvalidDataException)
            return new InstallerException(
                "The downloaded archive is damaged. Delete the .agent-hub runtime folder and run the launcher again.");
        return new InstallerException(
            "Agent Hub could not start. Check free disk space and folder permissions, then run the launcher again.");
    }

    static string Describe(Exception error) {
        if (error is InstallerException || error is StopException) return error.Message;
        return TranslateException(error, "the required files").Message;
    }

    static string FirstLine(string text) {
        if (String.IsNullOrEmpty(text)) return "";
        string trimmed = text.Trim();
        int newline = trimmed.IndexOfAny(new char[] { '\r', '\n' });
        string line = newline >= 0 ? trimmed.Substring(0, newline) : trimmed;
        if (line.Length > 240) line = line.Substring(0, 240);
        return line;
    }

    static void BootstrapApp(string home, string node,
        Action<string, int> progress, Func<bool> isCancelled) {
        Report(progress, isCancelled, "Installing Agent Hub…", -1);
        bool quiet = progress != null;
        string temp = Path.Combine(Path.GetTempPath(), "agenthub-" + Guid.NewGuid().ToString("N"));
        try {
            Directory.CreateDirectory(temp);
            string bootstrapPath = Path.Combine(temp, "bootstrap.mjs");
            string payloadPath = Path.Combine(temp, "agent-hub.json.gz");
            WriteResource("bootstrap", bootstrapPath);
            WriteResource("payload", payloadPath);
            string parameters = Quote(bootstrapPath) + " --payload " + Quote(payloadPath);
            ProcessStartInfo info = new ProcessStartInfo(node, parameters);
            info.WorkingDirectory = home;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            StringBuilder errors = new StringBuilder();
            using (Process child = Process.Start(info)) {
                if (child == null)
                    throw new InstallerException(
                        "Agent Hub could not start its installer. Run the launcher again.");
                child.StandardInput.Close();
                child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                    if (e.Data != null && !quiet) Console.Out.WriteLine(e.Data);
                };
                child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                    if (e.Data == null) return;
                    lock (errors) errors.AppendLine(e.Data);
                    if (!quiet) Console.Error.WriteLine(e.Data);
                };
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                while (!child.WaitForExit(200)) {
                    if (isCancelled != null && isCancelled()) {
                        try {
                            child.Kill();
                        } catch {}
                        child.WaitForExit();
                        throw new CancelledException();
                    }
                }
                child.WaitForExit();
                if (child.ExitCode != 0) {
                    if (quiet) {
                        string detail = FirstLine(errors.ToString());
                        if (detail.Length == 0)
                            detail = "Agent Hub could not be installed. Run the launcher again.";
                        throw new InstallerException(detail);
                    }
                    throw new StopException();
                }
            }
        } catch (Exception error) {
            if (error is InstallerException || error is CancelledException || error is StopException)
                throw;
            throw TranslateException(error, "the installer files");
        } finally {
            try {
                if (Directory.Exists(temp)) Directory.Delete(temp, true);
            } catch {}
        }
    }

    static InstallPlan Prepare(bool checkout, string checkoutRoot, string home, string arch,
        Action<string, int> progress, Func<bool> isCancelled, Action<Action> registerCancel) {
        InstallPlan plan = new InstallPlan();
        string node = Environment.GetEnvironmentVariable("AGENT_HUB_NODE");
        if (!String.IsNullOrEmpty(node)) {
            if (!Path.IsPathRooted(node) || !File.Exists(node))
                throw new InstallerException(
                    "The Node path in AGENT_HUB_NODE was not found. Set it to Node.js 24 or newer, or clear it and run the launcher again.");
            if (!NodeIs24(node))
                throw new InstallerException(
                    "The Node.js in AGENT_HUB_NODE is too old or does not start. Set it to Node.js 24 or newer, or clear it and run the launcher again.");
            plan.Node = node;
            if (checkout) {
                plan.AppRoot = checkoutRoot;
            } else {
                BootstrapApp(home, plan.Node, progress, isCancelled);
                plan.AppRoot = Path.Combine(home, ".agent-hub", "app");
            }
            return plan;
        }
        if (checkout) {
            string pathNode = FindNodeOnPath();
            if (pathNode != null && NodeIs24(pathNode)) {
                plan.Node = pathNode;
                plan.AppRoot = checkoutRoot;
                return plan;
            }
        }
        EnsurePrivateRuntime(home, arch, progress, isCancelled, registerCancel);
        Dictionary<string, RuntimeInfo> map = LoadRuntimeInfo();
        RuntimeInfo info = map["win-" + arch];
        string runtimeRoot = Path.Combine(home, ".agent-hub", "runtime");
        plan.Node = Path.Combine(runtimeRoot, info.DirName, "node.exe");
        if (checkout) {
            plan.AppRoot = checkoutRoot;
        } else {
            BootstrapApp(home, plan.Node, progress, isCancelled);
            plan.AppRoot = Path.Combine(home, ".agent-hub", "app");
        }
        return plan;
    }

    static int RunManager(InstallPlan plan, string[] managerArgs, bool gui) {
        string script = Path.Combine(plan.AppRoot, "bin", "updater.js");
        if (!File.Exists(script))
            throw new InstallerException(
                "The Agent Hub files are missing. Run the launcher again to reinstall them.");
        string parameters = Quote(script);
        for (int index = 0; index < managerArgs.Length; index++)
            parameters += " " + Quote(managerArgs[index]);
        ProcessStartInfo info = new ProcessStartInfo(plan.Node, parameters);
        info.WorkingDirectory = plan.AppRoot;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardInput = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.StandardOutputEncoding = Encoding.UTF8;
        info.StandardErrorEncoding = Encoding.UTF8;
        using (Process child = Process.Start(info)) {
            if (child == null)
                throw new InstallerException(
                    "Agent Hub could not start the manager. Run the launcher from a terminal and try again.");
            child.StandardInput.Close();
            object errorLock = new object();
            string lastError = null;
            child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data != null && !gui) Console.Out.WriteLine(e.Data);
            };
            child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data == null) return;
                if (!gui) {
                    Console.Error.WriteLine(e.Data);
                    return;
                }
                string line = e.Data.Trim();
                if (line.Length > 300) line = line.Substring(0, 300);
                if (line.Length == 0) return;
                lock (errorLock) lastError = line;
            };
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            // Without a time limit, WaitForExit also waits until the asynchronous readers have finished.
            child.WaitForExit();
            if (gui && child.ExitCode != 0) {
                string line;
                lock (errorLock) line = lastError;
                string message =
                    "Agent Hub could not start the manager. Run the launcher from a terminal and run doctor for details.";
                if (line != null)
                    message = "Agent Hub could not start the manager." + Environment.NewLine + line;
                MessageBox.Show(
                    message,
                    "Agent Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            return child.ExitCode;
        }
    }

    static int RunGui(string home, string arch, bool checkout, string checkoutRoot) {
        using (ProgressForm form = new ProgressForm()) {
            InstallPlan plan = null;
            Exception failure = null;
            Thread worker = new Thread(delegate() {
                try {
                    form.SetProgress("Starting Agent Hub…", -1);
                    if (!checkout) CheckHomeWritable(home);
                    plan = Prepare(checkout, checkoutRoot, home, arch,
                        new Action<string, int>(form.SetProgress),
                        new Func<bool>(delegate { return form.WasCancelled; }),
                        new Action<Action>(form.SetCancelAction));
                } catch (Exception error) {
                    failure = error;
                }
                form.MarkDone();
            });
            form.Load += delegate(object sender, EventArgs e) {
                worker.IsBackground = true;
                worker.Start();
            };
            Application.Run(form);
            if (worker.IsAlive) worker.Join(5000);
            if (failure is CancelledException || form.WasCancelled) return 1;
            if (failure != null) {
                MessageBox.Show(Describe(failure), "Agent Hub",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            if (plan == null) return 1;
            return RunManager(plan, new string[] { "gui" }, true);
        }
    }

    [STAThread]
    static int Main(string[] args) {
        EnableLongPaths();
        bool gui = args.Length == 0;
        if (!gui) AttachParentConsole();
        try {
            string home = GetHome();
            string arch = GetArch();
            bool checkout;
            string checkoutRoot = FindCheckout(out checkout);
            if (gui) return RunGui(home, arch, checkout, checkoutRoot);
            if (!checkout) CheckHomeWritable(home);
            InstallPlan plan = Prepare(checkout, checkoutRoot, home, arch, null, null, null);
            return RunManager(plan, args, false);
        } catch (CancelledException) {
            return 1;
        } catch (StopException) {
            return 1;
        } catch (Exception error) {
            string message = Describe(error);
            if (gui)
                MessageBox.Show(message, "Agent Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            else
                Console.Error.WriteLine(message);
            return 1;
        }
    }
}
