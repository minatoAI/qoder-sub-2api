using System;
using System.IO;
using System.Diagnostics;
using System.Security.Principal;
using System.Threading;

// A console executable can acquire a Windows Terminal tab before it even
// parses -WindowStyle Hidden. Start the entire tree from a GUI subsystem host.
class QoderFlashHost {
    static int Main(string[] args) {
        try {
            if (args.Length != 1) return 2;
            var script = Path.GetFullPath(@"src\main.ts");
            var info = new ProcessStartInfo(args[0], "\"" + script + "\" --managed") {
                CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true
            };
            info.EnvironmentVariables.Clear();
            foreach (var k in new[]{"PATH","PATHEXT","WINDIR","SYSTEMROOT","TEMP","TMP","COMSPEC","USERPROFILE","APPDATA","LOCALAPPDATA","SYSTEMDRIVE","PROGRAMFILES","HOME","USERNAME"}) {
                var value = Environment.GetEnvironmentVariable(k);
                if (!String.IsNullOrEmpty(value)) info.EnvironmentVariables[k] = value;
            }

            foreach (var key in new[]{"QODER_ACCESS_TOKEN","QODER_LOCAL_API_KEY"}) {
                var value = Environment.GetEnvironmentVariable(key, EnvironmentVariableTarget.User);
                if (String.IsNullOrWhiteSpace(value)) return 3;
                info.EnvironmentVariables[key] = value;
            }
            var name = @"Local\QoderFlash-" + WindowsIdentity.GetCurrent().User.Value + "-stop";
            using (var stop = new EventWaitHandle(false,EventResetMode.AutoReset,name))
            using (var child = Process.Start(info)) {
                while (!child.HasExited) {
                    if (stop.WaitOne(300)) {
                        child.StandardInput.Close();
                        return child.WaitForExit(20000) ? 0 : 4;
                    }
                }
                return child.ExitCode;
            }
        } catch { return 1; }
    }
}
