using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;

// Keep the extraction worker independent of the client being replaced.
internal static class Setup {
    static int Install(string mode) {
        string dir=Path.Combine(Path.GetTempPath(),"LuoJieSetup-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try {
            foreach(string name in new[]{"Manager.ps1","client.zip","LuoJie.ico"}) {
                using(var input=Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
                using(var output=new FileStream(Path.Combine(dir,name),FileMode.CreateNew,FileAccess.Write))
                    input.CopyTo(output);
            }
            string shell=Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe");
            string command="-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""+
                Path.Combine(dir,"Manager.ps1")+"\" -Action Install"+mode;
            var start=new ProcessStartInfo(shell,command) {
                WorkingDirectory=dir, UseShellExecute=false, CreateNoWindow=true
            };
            start.EnvironmentVariables.Remove("PSModulePath");
            using(var worker=Process.Start(start)) {
                worker.WaitForExit();
                return worker.ExitCode;
            }
        } finally {
            foreach(string name in new[]{"Manager.ps1","client.zip","LuoJie.ico"}) File.Delete(Path.Combine(dir,name));
            Directory.Delete(dir);
        }
    }

    [STAThread] static int Main(string[] args) {
        try {
            if(args.Length==1 && args[0]=="--quiet")return Install(" -Quiet");
            if(args.Length==1 && args[0]=="--apply")return Install(" -Quiet -Automatic");
            if(args.Length==1 && args[0]=="--apply-now")return Install(" -Quiet -Automatic -AllowActiveProxy");
            if(args.Length!=0)return 2;
            Application.EnableVisualStyles();
            int result=1;
            using(var form=new Form { Text="安装络阶",Width=390,Height=138,
                    FormBorderStyle=FormBorderStyle.FixedDialog,StartPosition=FormStartPosition.CenterScreen,
                    MaximizeBox=false,MinimizeBox=false,ControlBox=false }) {
                form.Controls.Add(new Label {Left=22,Top=18,Width=340,Height=24,Text="正在校验并安装络阶，请稍候…"});
                form.Controls.Add(new ProgressBar {Left=22,Top=50,Width=332,Height=16,Style=ProgressBarStyle.Marquee});
                form.Shown+=async (sender,e)=>{
                    try { result=await Task.Run(()=>Install("")); }
                    catch(Exception ex){ MessageBox.Show(ex.Message,"安装失败"); }
                    finally { form.Close(); }
                };
                Application.Run(form);
            }
            return result;
        } catch(Exception ex) {
            if(args.Length==0)MessageBox.Show(ex.Message,"安装失败");
            return 1;
        }
    }
}
