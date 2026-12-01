using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

public static class CaptureSmoke {
    const BindingFlags Hidden = BindingFlags.Instance | BindingFlags.NonPublic;
    static readonly Type Type = typeof(ChipMateCapture);
    static void Mouse(Form window, string name, int x, int y) {
        Type.GetMethod(name, Hidden).Invoke(window, new object[] {
            new MouseEventArgs(MouseButtons.Left, 1, x, y, 0)
        });
    }
    static Form Open(Bitmap fixture) {
        Form window = (Form)Activator.CreateInstance(Type, Hidden, null,
            new object[] {new Rectangle(Point.Empty, fixture.Size), fixture}, null);
        window.Show();
        Mouse(window, "OnMouseDown", 20, 20);
        Mouse(window, "OnMouseUp", 180, 100);
        Application.DoEvents();
        return window;
    }
    static Button Action(Form window, string name) {
        Control[] controls = window.Controls.Find(name, true);
        if (controls.Length != 1 || !(controls[0] is Button) || !controls[0].Visible || controls[0].AccessibleName != name)
            throw new Exception("缺少可操作的截图按钮：" + name);
        return (Button)controls[0];
    }
    public static void Run() {
        using (Bitmap fixture = new Bitmap(400, 200)) {
            using (Graphics g = Graphics.FromImage(fixture)) {
                g.Clear(Color.White);
                g.FillRectangle(Brushes.Blue, 0, 0, 10, 10);
            }
            Clipboard.SetText("截图验收");
            using (Form window = Open(fixture)) {
                Action(window, "取消").PerformClick();
                if ((string)Type.GetField("result", Hidden).GetValue(window) != "" || Clipboard.GetText() != "截图验收")
                    throw new Exception("取消截图时错误地产生了图片");
            }
            using (Form window = Open(fixture)) {
                Button undo = Action(window, "撤销");
                Control toolbar = undo.Parent;
                if (!window.ClientRectangle.Contains(toolbar.Bounds) || toolbar.Height == 0)
                    throw new Exception("窄屏工具栏超出可视区域");
                foreach (Control control in toolbar.Controls)
                    if (!toolbar.ClientRectangle.Contains(control.Bounds)) throw new Exception("窄屏工具栏裁切了按钮：" + control.Name);
                if (undo.Enabled) throw new Exception("空选区错误地允许撤销");
                foreach (string tool in new[]{"矩形","箭头","画笔"}) {
                    Button action = Action(window, tool);
                    action.PerformClick();
                    if (action.AccessibleDescription != "当前标注工具") throw new Exception("工具切换状态缺失：" + tool);
                    Mouse(window, "OnMouseDown", 40, 40);
                    Mouse(window, "OnMouseMove", 60, 60);
                    Mouse(window, "OnMouseUp", 80, 80);
                }
                if (!undo.Enabled) throw new Exception("标注后撤销按钮不可用");
                undo.PerformClick();
                var marks = (System.Collections.IList)Type.GetField("marks",Hidden).GetValue(window);
                if (marks.Count != 2) throw new Exception("撤销后标记数量错误");
                Action(window, "完成").PerformClick();
                byte[] bytes = Convert.FromBase64String((string)Type.GetField("result",Hidden).GetValue(window));
                using (MemoryStream buffer = new MemoryStream(bytes))
                using (Bitmap image = new Bitmap(buffer)) {
                    if (image.Width != 160 || image.Height != 80 || image.GetPixel(20,20).G > 100 ||
                        image.GetPixel(0,0).ToArgb() != Color.White.ToArgb()) throw new Exception("选区或标记像素错误");
                    using (Image clipboard = Clipboard.GetImage()) {
                        if (clipboard == null || clipboard.Size != image.Size) throw new Exception("剪贴板缺少正确尺寸的截图");
                        using (Bitmap copy = new Bitmap(clipboard)) {
                            for (int y = 0; y < image.Height; y++)
                                for (int x = 0; x < image.Width; x++)
                                    if (copy.GetPixel(x,y).ToArgb() != image.GetPixel(x,y).ToArgb())
                                        throw new Exception("剪贴板图片的像素与截图附件不一致");
                        }
                    }
                }
            }
        }
    }
}
