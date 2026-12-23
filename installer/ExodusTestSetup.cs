using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

namespace ExodusTestSetup
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            bool silent = false;
            bool noLaunch = false;
            bool updateMode = false;
            int waitPid = 0;
            string installDir = null;
            string dataDir = null;
            string relaunchArgs = null;

            foreach (string rawArg in args)
            {
                string arg = rawArg ?? string.Empty;
                if (arg.Equals("/silent", StringComparison.OrdinalIgnoreCase) ||
                    arg.Equals("--silent", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
                else if (arg.Equals("/nolaunch", StringComparison.OrdinalIgnoreCase) ||
                         arg.Equals("--nolaunch", StringComparison.OrdinalIgnoreCase))
                {
                    noLaunch = true;
                }
                else if (arg.Equals("/update", StringComparison.OrdinalIgnoreCase) ||
                         arg.Equals("--update", StringComparison.OrdinalIgnoreCase))
                {
                    updateMode = true;
                    silent = true;
                }
                else if (arg.StartsWith("/dir=", StringComparison.OrdinalIgnoreCase))
                {
                    installDir = arg.Substring(5).Trim('"');
                }
                else if (arg.StartsWith("--dir=", StringComparison.OrdinalIgnoreCase))
                {
                    installDir = arg.Substring(6).Trim('"');
                }
                else if (arg.StartsWith("/datadir=", StringComparison.OrdinalIgnoreCase))
                {
                    dataDir = arg.Substring(9).Trim('"');
                }
                else if (arg.StartsWith("--datadir=", StringComparison.OrdinalIgnoreCase))
                {
                    dataDir = arg.Substring(10).Trim('"');
                }
                else if (arg.StartsWith("/pid=", StringComparison.OrdinalIgnoreCase))
                {
                    int.TryParse(arg.Substring(5).Trim('"'), out waitPid);
                }
                else if (arg.StartsWith("/relaunchargs=", StringComparison.OrdinalIgnoreCase))
                {
                    relaunchArgs = arg.Substring(14).Trim('"');
                }
                else if (arg.Equals("/relaunch", StringComparison.OrdinalIgnoreCase))
                {
                    noLaunch = false;
                }
            }

            if (string.IsNullOrEmpty(installDir))
            {
                installDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Programs",
                    "ExodusTest");
            }
            installDir = Path.GetFullPath(installDir);
            if (string.IsNullOrEmpty(dataDir))
            {
                dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ExodusTest", "userData");
            }
            dataDir = Path.GetFullPath(dataDir);

            if (silent)
            {
                try
                {
                    if (waitPid > 0) InstallerEngine.WaitForProcessExit(waitPid, 120000);
                    InstallerEngine.Install(installDir, noLaunch, null, dataDir, relaunchArgs, updateMode);
                    return 0;
                }
                catch (Exception ex)
                {
                    try { Console.Error.WriteLine(ex.ToString()); } catch { }
                    try
                    {
                        string logDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ExodusTest", "updates");
                        Directory.CreateDirectory(logDir);
                        File.AppendAllText(Path.Combine(logDir, "installer-error.log"), "[" + DateTime.UtcNow.ToString("o") + "] " + ex + Environment.NewLine);
                    }
                    catch { }
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(installDir, noLaunch));
            return 0;
        }
    }

    internal sealed class SetupForm : Form
    {
        private readonly string _installDir;
        private readonly bool _noLaunch;
        private readonly Button _installButton;
        private readonly Button _exitButton;
        private readonly ProgressBar _progress;
        private readonly Label _statusLabel;

        public SetupForm(string installDir, bool noLaunch)
        {
            _installDir = installDir;
            _noLaunch = noLaunch;

            Text = "Exodus Test Setup";
            ClientSize = new Size(590, 365);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = true;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            Font = SystemFonts.MessageBoxFont;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            Label title = new Label();
            title.Text = "Exodus Test \u2014 Standalone Setup";
            title.Font = new Font(Font.FontFamily, 15f, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(24, 30, 54);
            title.AutoSize = true;
            title.Location = new Point(24, 20);
            Controls.Add(title);

            Label subtitle = new Label();
            subtitle.Text = "A separate, isolated Exodus wallet simulation.\nNo Exodus installation, Node.js or build tools are required.\nAutomatic updates keep it up to date (portfolio data stays local).";
            subtitle.Font = new Font(Font.FontFamily, 9.5f, FontStyle.Regular);
            subtitle.ForeColor = Color.FromArgb(70, 78, 100);
            subtitle.AutoSize = true;
            subtitle.Location = new Point(26, 58);
            Controls.Add(subtitle);

            Panel rule = new Panel();
            rule.BackColor = Color.FromArgb(226, 230, 240);
            rule.Location = new Point(24, 106);
            rule.Size = new Size(542, 1);
            Controls.Add(rule);

            Label info = new Label();
            info.Text =
                "What the installer does:\r\n" +
                "\u2022  Installs the app to:\r\n    " + installDir + "\r\n" +
                "\u2022  Creates an \u201cExodus Test\u201d shortcut on your Desktop and Start Menu\r\n" +
                "\u2022  Uses its own data folder: %LOCALAPPDATA%\\ExodusTest\\userData\r\n" +
                "\u2022  Never opens or modifies your real Exodus wallet\r\n" +
                "\u2022  Auto-updates from official GitHub releases (your portfolios stay local)\r\n" +
                "\u2022  Needs about 450 MB of free disk space";
            info.Font = new Font(Font.FontFamily, 9f, FontStyle.Regular);
            info.ForeColor = Color.FromArgb(36, 42, 58);
            info.AutoSize = true;
            info.Location = new Point(26, 122);
            Controls.Add(info);

            LinkLabel review = new LinkLabel();
            review.Text = "Source code, checksums & safety review: github.com/junoooo1/exodus-test";
            review.AutoSize = true;
            review.Location = new Point(26, 292);
            review.LinkClicked += delegate
            {
                try { Process.Start(new ProcessStartInfo("https://github.com/junoooo1/exodus-test") { UseShellExecute = true }); }
                catch { }
            };
            Controls.Add(review);

            _progress = new ProgressBar();
            _progress.Style = ProgressBarStyle.Marquee;
            _progress.MarqueeAnimationSpeed = 28;
            _progress.Location = new Point(26, 264);
            _progress.Size = new Size(538, 14);
            _progress.Visible = false;
            Controls.Add(_progress);

            _statusLabel = new Label();
            _statusLabel.Text = "";
            _statusLabel.ForeColor = Color.FromArgb(70, 78, 100);
            _statusLabel.AutoSize = true;
            _statusLabel.Location = new Point(26, 318);
            Controls.Add(_statusLabel);

            _installButton = new Button();
            _installButton.Text = "Install && Launch";
            _installButton.Size = new Size(150, 32);
            _installButton.Location = new Point(414, 318);
            _installButton.Click += OnInstallClick;
            Controls.Add(_installButton);

            _exitButton = new Button();
            _exitButton.Text = "Cancel";
            _exitButton.Size = new Size(92, 32);
            _exitButton.Location = new Point(318, 318);
            _exitButton.Click += delegate { Close(); };
            Controls.Add(_exitButton);

            AcceptButton = _installButton;
            CancelButton = _exitButton;
        }

        private void OnInstallClick(object sender, EventArgs e)
        {
            if (Process.GetProcessesByName("ExodusTest").Length > 0)
            {
                MessageBox.Show(this,
                    "Exodus Test is currently running.\r\n\r\nClose it, then run setup again.",
                    "Exodus Test Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            if (Directory.Exists(_installDir))
            {
                DialogResult answer = MessageBox.Show(this,
                    "An existing Exodus Test installation was found at:\r\n" + _installDir +
                    "\r\n\r\nReplace the program files? Your simulated balances and transactions are kept.",
                    "Exodus Test Setup", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (answer != DialogResult.Yes) return;
            }

            _installButton.Enabled = false;
            _exitButton.Enabled = false;
            _progress.Visible = true;
            _statusLabel.Text = "Installing... this can take up to a minute.";

            Thread worker = new Thread(delegate()
            {
                Exception failure = null;
                try
                {
                    InstallerEngine.Install(_installDir, _noLaunch, delegate(string message)
                    {
                        try
                        {
                            BeginInvoke((Action)delegate { _statusLabel.Text = message; });
                        }
                        catch { }
                    }, null, null, false);
                }
                catch (Exception ex)
                {
                    failure = ex;
                }

                try
                {
                    BeginInvoke((Action)delegate { OnInstallFinished(failure); });
                }
                catch { }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void OnInstallFinished(Exception failure)
        {
            _progress.Visible = false;
            _installButton.Enabled = true;
            _exitButton.Enabled = true;

            if (failure != null)
            {
                _statusLabel.Text = "Installation failed.";
                MessageBox.Show(this,
                    "The installation could not be completed.\r\n\r\n" + failure.Message,
                    "Exodus Test Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            _statusLabel.Text = "Installed.";
            string message = _noLaunch
                ? "Exodus Test is installed.\r\n\r\nYou can start it from the Exodus Test shortcut on your Desktop or Start Menu."
                : "Exodus Test is installed and starting now.\r\n\r\nYou can open it anytime from the Exodus Test shortcut on your Desktop or Start Menu.";
            MessageBox.Show(this, message, "Exodus Test Setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
            Close();
        }
    }

    internal static class InstallerEngine
    {
        private const string PayloadResourceName = "payload.zip";

        public static void WaitForProcessExit(int pid, int timeoutMs)
        {
            try
            {
                Process p = Process.GetProcessById(pid);
                if (p == null) return;
                if (!p.WaitForExit(timeoutMs))
                    throw new InvalidOperationException("Timed out waiting for Exodus Test to exit before updating.");
            }
            catch (ArgumentException)
            {
                // Process already exited.
            }
        }

        public static void Install(string installDir, bool noLaunch, Action<string> progress, string dataDirArg, string relaunchArgs, bool updateMode)
        {
            if (string.IsNullOrEmpty(installDir))
                throw new InvalidOperationException("No installation folder was specified.");

            installDir = Path.GetFullPath(installDir);
            string pathRoot = Path.GetPathRoot(installDir);
            if (string.IsNullOrEmpty(pathRoot) ||
                string.Equals(installDir.TrimEnd('\\'), pathRoot.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) ||
                string.Equals(installDir.TrimEnd('\\'), Environment.GetFolderPath(Environment.SpecialFolder.UserProfile).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("Refusing to install into an unsafe folder: " + installDir);
            }

            for (int attempt = 0; attempt < 30; attempt++)
            {
                if (Process.GetProcessesByName("ExodusTest").Length == 0) break;
                if (attempt == 29) throw new InvalidOperationException("Exodus Test is currently running. Close it and run setup again.");
                Thread.Sleep(1000);
            }

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string dataDir = string.IsNullOrEmpty(dataDirArg)
                ? Path.Combine(localAppData, "ExodusTest", "userData")
                : Path.GetFullPath(dataDirArg);
            string tempZip = Path.Combine(Path.GetTempPath(), "ExodusTestSetup-" + Guid.NewGuid().ToString("N") + ".zip");

            try
            {
                if (progress != null) progress("Extracting application files...");
                if (Directory.Exists(installDir)) Directory.Delete(installDir, true);
                Directory.CreateDirectory(installDir);

                using (Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream(PayloadResourceName))
                {
                    if (resource == null)
                        throw new InvalidOperationException("The embedded application payload is missing from this setup file.");
                    using (FileStream output = new FileStream(tempZip, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        resource.CopyTo(output);
                    }
                }

                ZipFile.ExtractToDirectory(tempZip, installDir);

                string exePath = Path.Combine(installDir, "ExodusTest.exe");
                if (!File.Exists(exePath))
                    throw new InvalidOperationException("Extraction finished but ExodusTest.exe was not found.");

                if (progress != null) progress("Creating shortcuts...");
                Directory.CreateDirectory(dataDir);

                string desktopLink = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Exodus Test.lnk");
                string startMenuLink = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Exodus Test.lnk");
                CreateShortcut(desktopLink, exePath, installDir, dataDir);
                CreateShortcut(startMenuLink, exePath, installDir, dataDir);

                if (!noLaunch)
                {
                    if (progress != null) progress("Launching Exodus Test...");
                    ProcessStartInfo startInfo = new ProcessStartInfo();
                    startInfo.FileName = exePath;
                    startInfo.Arguments = "--datadir=\"" + dataDir + "\"";
                    startInfo.WorkingDirectory = installDir;
                    startInfo.UseShellExecute = false;
                    Process.Start(startInfo);
                }
            }
            finally
            {
                try { if (File.Exists(tempZip)) File.Delete(tempZip); } catch { }
            }
        }

        private static void CreateShortcut(string linkPath, string exePath, string workingDirectory, string dataDir)
        {
            string folder = Path.GetDirectoryName(linkPath);
            if (!string.IsNullOrEmpty(folder) && !Directory.Exists(folder)) Directory.CreateDirectory(folder);

            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null)
                throw new InvalidOperationException("Windows Script Host is not available on this system.");

            dynamic shell = Activator.CreateInstance(shellType);
            dynamic shortcut = shell.CreateShortcut(linkPath);
            shortcut.TargetPath = exePath;
            shortcut.Arguments = "--datadir=\"" + dataDir + "\"";
            shortcut.WorkingDirectory = workingDirectory;
            shortcut.IconLocation = exePath + ",0";
            shortcut.Description = "Exodus Test - isolated wallet simulation";
            shortcut.Save();
        }
    }
}
