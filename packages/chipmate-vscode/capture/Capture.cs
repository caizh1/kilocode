using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Drawing.Drawing2D;
using System.Collections.Generic;
using System.IO;
using System.Windows.Forms;
using System.Runtime.InteropServices;

public sealed class ChipMateCapture : Form {
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    readonly Bitmap desktop;
    readonly CaptureToolbar tools;
    readonly ToolTip hints = new ToolTip();
    readonly List<Mark> marks = new List<Mark>();
    class Mark {
        public string Tool, Text;
        public Color Color;
        public List<Point> Points = new List<Point>();
    }
    Mark drawing;
    Point start;
    Rectangle selection, display;
    int scale = 100;
    bool selecting, selected;
    string tool = "矩形";
    Color ink = Color.Red;
    string result = "";
    ChipMateCapture(Rectangle bounds, Bitmap bitmap) {
        desktop = bitmap;
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Bounds = bounds;
        TopMost = true;
        DoubleBuffered = KeyPreview = true;
        Cursor = Cursors.Cross;
        tools = new CaptureToolbar(desktop) { Visible = false };
        Controls.Add(tools);
        foreach (string label in new[]{"矩形","箭头","画笔","文字"}) {
            hints.SetToolTip(tools.Add(label, "", false, delegate {
                tool = label;
                RefreshTools();
            }), label);
        }
        hints.SetToolTip(tools.Add("颜色", "", false, ChooseColor), "标注颜色");
        hints.SetToolTip(tools.Add("撤销", "", true, delegate { Undo(); }), "撤销（Ctrl+Z）");
        hints.SetToolTip(tools.Add("取消", "Esc", true, delegate { Close(); }), "取消截图（Esc）");
        hints.SetToolTip(tools.Add("完成", "完成", true, delegate { Finish(); }), "完成截图（Enter）");
        RefreshTools();
    }
    protected override void Dispose(bool disposing) {
        if (disposing) hints.Dispose();
        base.Dispose(disposing);
    }
    void ChooseColor(object sender, EventArgs e) {
        using (ColorDialog dialog = new ColorDialog { Color = ink }) {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            ink = dialog.Color;
            RefreshTools();
        }
    }
    void RefreshTools() {
        tools.UpdateActions(tool, ink, marks.Count > 0);
    }
    Rectangle DisplayArea(Point point, bool working) {
        Screen screen = Screen.FromPoint(PointToScreen(point));
        Rectangle area = Rectangle.Intersect(ClientRectangle, RectangleToClient(working ? screen.WorkingArea : screen.Bounds));
        return area.Width > 0 && area.Height > 0 ? area : ClientRectangle;
    }
    static Rectangle Box(Point a, Point b) {
        return Rectangle.FromLTRB(Math.Min(a.X,b.X), Math.Min(a.Y,b.Y), Math.Max(a.X,b.X), Math.Max(a.Y,b.Y));
    }
    protected override void OnMouseDown(MouseEventArgs e) {
        if (e.Button != MouseButtons.Left) return;
        if (!selected) {
            start = e.Location;
            display = DisplayArea(start, false);
            scale = CaptureStyle.DisplayScale(PointToScreen(start));
            selecting = Capture = true;
            return;
        }
        if (!selection.Contains(e.Location)) return;
        Mark mark = new Mark { Tool = tool, Color = ink };
        mark.Points.Add(e.Location);
        if (tool == "文字") {
            mark.Text = Microsoft.VisualBasic.Interaction.InputBox("输入标注文字", "ChipMate");
            if (mark.Text.Length == 0) return;
        } else { drawing = mark; Capture = true; }
        marks.Add(mark);
        RefreshTools();
        Invalidate();
    }
    protected override void OnMouseMove(MouseEventArgs e) {
        if (selecting) {
            selection = Rectangle.Intersect(Box(start, e.Location), ClientRectangle);
            if (!display.Contains(selection.Location)) {
                display = DisplayArea(selection.Location, false);
                scale = CaptureStyle.DisplayScale(PointToScreen(selection.Location));
            }
        }
        else if (drawing != null) {
            if (drawing.Tool != "画笔" && drawing.Points.Count > 1) drawing.Points.RemoveAt(1);
            drawing.Points.Add(e.Location);
        } else return;
        Invalidate();
    }
    protected override void OnMouseUp(MouseEventArgs e) {
        if (e.Button != MouseButtons.Left) return;
        OnMouseMove(e);
        Capture = false;
        drawing = null;
        if (!selecting) return;
        selecting = false;
        selected = selection.Width > 1 && selection.Height > 1;
        if (selected) {
            tools.Place(DisplayArea(e.Location, true), selection, CaptureStyle.DisplayScale(PointToScreen(e.Location)));
        } else selection = Rectangle.Empty;
        Invalidate();
    }
    void PaintMarks(Graphics g) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        foreach (Mark mark in marks) {
            Point a = mark.Points[0], b = mark.Points[mark.Points.Count-1];
            using (Pen pen = new Pen(mark.Color, 3))
            using (Brush brush = new SolidBrush(mark.Color)) {
                if (mark.Tool == "文字") { using (Font font = new Font("Microsoft YaHei UI",16,GraphicsUnit.Pixel)) g.DrawString(mark.Text,font,brush,a); }
                else if (mark.Tool == "矩形") g.DrawRectangle(pen,Box(a,b));
                else if (mark.Tool == "箭头") { pen.EndCap = LineCap.ArrowAnchor; g.DrawLine(pen,a,b); }
                else if (mark.Points.Count > 1) g.DrawLines(pen,mark.Points.ToArray());
            }
        }
    }
    protected override void OnPaint(PaintEventArgs e) {
        e.Graphics.DrawImageUnscaled(desktop,0,0);
        using (Brush shade = new SolidBrush(Color.FromArgb(115, Color.Black)))
        using (Region outside = new Region(ClientRectangle)) {
            outside.Exclude(selection);
            e.Graphics.FillRegion(shade, outside);
        }
        if (selection.Width < 2 || selection.Height < 2) return;
        GraphicsState state = e.Graphics.Save();
        e.Graphics.SetClip(selection, CombineMode.Intersect);
        PaintMarks(e.Graphics);
        e.Graphics.Restore(state);
        PaintSelection(e.Graphics);
    }
    void PaintSelection(Graphics graphics) {
        Rectangle border = new Rectangle(selection.X, selection.Y, selection.Width - 1, selection.Height - 1);
        Color line = CaptureStyle.HighContrast ? SystemColors.Highlight : Color.FromArgb(40, 201, 255);
        Color corner = CaptureStyle.HighContrast ? SystemColors.Highlight : Color.FromArgb(173, 236, 255);
        int length = Math.Min(CaptureStyle.Pixels(12, scale), Math.Min(border.Width, border.Height) / 2);
        using (Pen pen = new Pen(line, CaptureStyle.Pixels(1, scale))) graphics.DrawRectangle(pen, border);
        using (Pen pen = new Pen(corner, CaptureStyle.Pixels(2, scale))) {
            graphics.DrawLines(pen, new[] { new Point(border.Left, border.Top + length), border.Location, new Point(border.Left + length, border.Top) });
            graphics.DrawLines(pen, new[] { new Point(border.Right - length, border.Top), new Point(border.Right, border.Top), new Point(border.Right, border.Top + length) });
            graphics.DrawLines(pen, new[] { new Point(border.Left, border.Bottom - length), new Point(border.Left, border.Bottom), new Point(border.Left + length, border.Bottom) });
            graphics.DrawLines(pen, new[] { new Point(border.Right - length, border.Bottom), new Point(border.Right, border.Bottom), new Point(border.Right, border.Bottom - length) });
        }
        string size = selection.Width + " × " + selection.Height;
        int gap = CaptureStyle.Pixels(6, scale);
        int height = CaptureStyle.Pixels(24, scale);
        using (Font font = CaptureStyle.LabelFont(scale)) {
            int width = Math.Min(display.Width, CaptureStyle.TextWidth(size, font) + 2 * gap);
            int left = Math.Max(display.Left, Math.Min(selection.Left, display.Right - width));
            int above = selection.Top - gap - height;
            int top = Math.Max(display.Top, Math.Min(above >= display.Top ? above : selection.Top + gap, display.Bottom - height));
            Rectangle label = new Rectangle(left, top, width, height);
            using (Brush brush = new SolidBrush(CaptureStyle.Surface)) CaptureStyle.FillRound(graphics, brush, label, CaptureStyle.Pixels(5, scale));
            TextRenderer.DrawText(graphics, size, font, label, CaptureStyle.Ink, CaptureStyle.TextFlags | TextFormatFlags.HorizontalCenter);
        }
    }
    void Undo() {
        if (marks.Count == 0) return;
        marks.RemoveAt(marks.Count-1);
        RefreshTools();
        Invalidate();
    }
    protected override bool ProcessCmdKey(ref Message msg, Keys key) {
        if (key == Keys.Escape) { Close(); return true; }
        if (key == (Keys.Control | Keys.Z)) { Undo(); return true; }
        if (key == Keys.Enter && selected) { Finish(); return true; }
        return base.ProcessCmdKey(ref msg,key);
    }
    void Finish() {
        if ((long)selection.Width*selection.Height > 16000000) { MessageBox.Show(this,"选区超过 1600 万像素，请重新框选。"); Reset(); return; }
        using (Bitmap image = desktop.Clone(selection,PixelFormat.Format32bppArgb))
        using (MemoryStream buffer = new MemoryStream()) {
            using (Graphics g = Graphics.FromImage(image)) { g.TranslateTransform(-selection.X,-selection.Y); PaintMarks(g); }
            image.Save(buffer,ImageFormat.Png);
            if (buffer.Length > 4194304) { MessageBox.Show(this,"图片超过 4 MiB，请缩小选区。"); Reset(); return; }
            result = Convert.ToBase64String(buffer.ToArray());
            try {
                Clipboard.SetImage(image);
            } catch (ExternalException) {
                MessageBox.Show(this, "截图复制到剪贴板失败。", "ChipMate", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            Close();
        }
    }
    void Reset() {
        selected = tools.Visible = false;
        Capture = false;
        drawing = null;
        marks.Clear();
        selection = Rectangle.Empty;
        RefreshTools();
        Invalidate();
    }
    public static string Run() {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        Rectangle bounds = SystemInformation.VirtualScreen;
        using (Bitmap image = new Bitmap(bounds.Width,bounds.Height)) {
            using (Graphics g = Graphics.FromImage(image)) g.CopyFromScreen(bounds.Location,Point.Empty,bounds.Size);
            using (ChipMateCapture form = new ChipMateCapture(bounds,image)) { form.ShowDialog(); return form.result; }
        }
    }
}

static class CaptureStyle {
    const int NearestMonitor = 2;
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point point, int flags);
    [DllImport("shcore.dll")] static extern int GetScaleFactorForMonitor(IntPtr monitor, out int factor);
    public static int DisplayScale(Point point) {
        int factor;
        return GetScaleFactorForMonitor(MonitorFromPoint(point, NearestMonitor), out factor) == 0 && factor > 0 ? factor : 100;
    }
    public static int Pixels(int value, int scale) { return (value * scale + 50) / 100; }
    public static bool HighContrast { get { return SystemInformation.HighContrast; } }
    public static Color Surface { get { return HighContrast ? SystemColors.Window : Color.FromArgb(23, 30, 43); } }
    public static Color Ink { get { return HighContrast ? SystemColors.WindowText : Color.FromArgb(232, 240, 252); } }
    public const TextFormatFlags TextFlags = TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
        TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter | TextFormatFlags.PreserveGraphicsClipping;
    public static Font LabelFont(int scale) {
        return new Font("Microsoft YaHei UI", Pixels(14, scale), FontStyle.Regular, GraphicsUnit.Pixel);
    }
    public static int TextWidth(string text, Font font) {
        return TextRenderer.MeasureText(text, font, new Size(int.MaxValue, int.MaxValue), TextFlags).Width;
    }
    public static GraphicsPath Round(Rectangle bounds, int radius) {
        GraphicsPath path = new GraphicsPath();
        int diameter = Math.Min(2 * radius, Math.Min(bounds.Width, bounds.Height));
        if (diameter < 2) {
            path.AddRectangle(bounds);
            return path;
        }
        path.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
        path.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
        path.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
        path.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90);
        path.CloseFigure();
        return path;
    }
    public static void FillRound(Graphics graphics, Brush brush, Rectangle rect, int radius) {
        using (GraphicsPath path = Round(rect, radius)) graphics.FillPath(brush, path);
    }
}

sealed class CaptureToolbar : FlowLayoutPanel {
    readonly Bitmap desktop;
    int scale = 100;
    public CaptureToolbar(Bitmap bitmap) {
        desktop = bitmap;
        BackColor = CaptureStyle.Surface;
        DoubleBuffered = true;
        Cursor = Cursors.Default;
        AccessibleName = "截图工具栏";
        AccessibleRole = AccessibleRole.ToolBar;
    }
    public Button Add(string action, string text, bool divider, EventHandler click) {
        CaptureToolButton button = new CaptureToolButton(action, text, divider) { TabIndex = Controls.Count };
        button.Click += click;
        Controls.Add(button);
        return button;
    }
    public void UpdateActions(string tool, Color swatch, bool canUndo) {
        foreach (CaptureToolButton button in Controls) {
            button.UpdateAppearance(tool, swatch);
            if (button.Name == "撤销") button.Enabled = canUndo;
        }
    }
    public void Place(Rectangle display, Rectangle selection, int factor) {
        // 给窄工作区预留折行空间，高 DPI 时同样能完整显示操作。
        scale = Math.Min(factor, Math.Max(50, Math.Min(display.Width * 100 / 230, display.Height * 100 / 140)));
        SuspendLayout();
        int inset = CaptureStyle.Pixels(6, scale);
        Padding = new Padding(inset);
        int width = Padding.Horizontal;
        foreach (CaptureToolButton button in Controls) {
            button.ResizeForScale(scale);
            width += button.Width + button.Margin.Horizontal;
        }
        width = Math.Min(width, display.Width);
        int height = Math.Min(GetPreferredSize(new Size(width, 0)).Height, display.Height);
        int left = Math.Max(display.Left, Math.Min(selection.Right - width, display.Right - width));
        int gap = CaptureStyle.Pixels(7, scale);
        int below = selection.Bottom + gap;
        int above = selection.Top - gap - height;
        int top = below + height <= display.Bottom ? below : above >= display.Top ? above : display.Bottom - gap - height;
        Bounds = new Rectangle(left, Math.Max(display.Top, top), width, height);
        using (GraphicsPath path = CaptureStyle.Round(ClientRectangle, CaptureStyle.Pixels(10, scale))) Region = new Region(path);
        Visible = true;
        ResumeLayout(true);
        Invalidate(true);
    }
    public void PaintSurface(Graphics graphics, Rectangle area) {
        if (Width == 0 || Height == 0) return;
        Rectangle target = new Rectangle(Point.Empty, area.Size);
        if (CaptureStyle.HighContrast) {
            graphics.FillRectangle(SystemBrushes.Window, target);
            return;
        }
        graphics.FillRectangle(SystemBrushes.ControlDarkDark, target);
        Rectangle source = new Rectangle(Left + area.Left, Top + area.Top, area.Width, area.Height);
        graphics.DrawImage(desktop, target, source, GraphicsUnit.Pixel);
        Rectangle gradient = new Rectangle(-area.Left, -area.Top, Width, Height);
        using (Brush brush = new LinearGradientBrush(gradient,
            Color.FromArgb(247, 34, 43, 60), Color.FromArgb(250, 18, 23, 34), LinearGradientMode.Vertical)) {
            graphics.FillRectangle(brush, target);
        }
    }
    protected override void OnPaintBackground(PaintEventArgs e) {
        PaintSurface(e.Graphics, ClientRectangle);
    }
    protected override void OnPaint(PaintEventArgs e) {
        if (Width < 2 || Height < 2) return;
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        Color color = CaptureStyle.HighContrast ? SystemColors.WindowText : Color.FromArgb(96, 113, 139);
        using (Pen pen = new Pen(color))
        using (GraphicsPath path = CaptureStyle.Round(new Rectangle(0, 0, Width - 1, Height - 1), CaptureStyle.Pixels(10, scale))) {
            e.Graphics.DrawPath(pen, path);
            foreach (CaptureToolButton button in Controls) {
                int x = button.Left - (button.Margin.Left + 1) / 2;
                int inset = CaptureStyle.Pixels(9, scale);
                if (button.Divider && x > Padding.Left + inset)
                    e.Graphics.DrawLine(pen, x, button.Top + inset, x, button.Bottom - inset);
            }
        }
    }
}

sealed class CaptureToolButton : Button {
    public readonly bool Divider;
    bool active, hovered;
    Color swatch;
    int scale = 100;

    public CaptureToolButton(string action, string text, bool divider) {
        Name = AccessibleName = action;
        Text = text;
        Divider = divider;
        AutoSize = false;
        TabStop = true;
        Cursor = Cursors.Hand;
        FlatStyle = FlatStyle.Flat;
        UseVisualStyleBackColor = false;
        BackColor = CaptureStyle.Surface;
        DoubleBuffered = true;
    }
    public void ResizeForScale(int factor) {
        scale = factor;
        int width = Name == "完成" ? 88 : Name == "取消" ? 60 : 40;
        Size = new Size(CaptureStyle.Pixels(width, scale), CaptureStyle.Pixels(38, scale));
        int inset = CaptureStyle.Pixels(1, scale);
        Margin = new Padding(CaptureStyle.Pixels(Divider ? 10 : 1, scale), inset, inset, inset);
    }
    public void UpdateAppearance(string tool, Color color) {
        bool current = Name == tool;
        if (active == current && (Name != "颜色" || swatch == color)) return;
        active = current;
        swatch = color;
        AccessibleDescription = active ? "当前标注工具" : null;
        Invalidate();
    }
    protected override void OnMouseEnter(EventArgs e) {
        base.OnMouseEnter(e);
        hovered = true;
        Invalidate();
    }
    protected override void OnMouseLeave(EventArgs e) {
        base.OnMouseLeave(e);
        hovered = false;
        Invalidate();
    }
    protected override void OnPaint(PaintEventArgs e) {
        Graphics graphics = e.Graphics;
        // 原生按钮重复利用绘图缓冲区，先完整绘制各自的底色。
        ((CaptureToolbar)Parent).PaintSurface(graphics, Bounds);
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        bool primary = Name == "完成";
        bool hover = Enabled && hovered;
        bool pressed = hover && Capture && (MouseButtons & MouseButtons.Left) != 0;
        Color ink = CaptureStyle.Ink;
        Color fill = Color.Empty;
        if (CaptureStyle.HighContrast) {
            if (Enabled && (primary || active || hover)) {
                fill = SystemColors.Highlight;
                ink = SystemColors.HighlightText;
            } else if (!Enabled) ink = SystemColors.GrayText;
        } else if (primary) {
            fill = pressed ? Color.FromArgb(39, 62, 205) : hover ? Color.FromArgb(63, 96, 249) : Color.FromArgb(51, 77, 235);
            ink = Color.White;
        } else if (active) {
            fill = hover ? Color.FromArgb(26, 88, 134) : Color.FromArgb(23, 71, 110);
            ink = Color.FromArgb(151, 228, 255);
        } else if (!Enabled) ink = Color.FromArgb(119, 134, 153);
        else if (hover) fill = pressed ? Color.FromArgb(49, 62, 81) : Color.FromArgb(59, 73, 93);
        if (!fill.IsEmpty)
            using (Brush brush = new SolidBrush(fill)) CaptureStyle.FillRound(graphics, brush, ClientRectangle, CaptureStyle.Pixels(7, scale));
        if (Focused && ShowFocusCues) {
            Rectangle focus = Rectangle.Inflate(ClientRectangle, -2, -2);
            using (Pen pen = new Pen(ink))
            using (GraphicsPath path = CaptureStyle.Round(focus, CaptureStyle.Pixels(5, scale))) graphics.DrawPath(pen, path);
        }
        float unit = scale / 100f;
        int icon = CaptureStyle.Pixels(18, scale);
        int gap = CaptureStyle.Pixels(6, scale);
        int left = (Width - icon) / 2;
        if (Text.Length > 0) {
            using (Font font = CaptureStyle.LabelFont(scale)) {
                int text = CaptureStyle.TextWidth(Text, font);
                left = (Width - icon - gap - text) / 2;
                TextRenderer.DrawText(graphics, Text, font, new Rectangle(left + icon + gap, 0, text + 2, Height), ink, CaptureStyle.TextFlags);
            }
        }
        GraphicsState state = graphics.Save();
        graphics.TranslateTransform(left, (Height - icon) / 2);
        graphics.ScaleTransform(unit, unit);
        DrawIcon(graphics, ink);
        graphics.Restore(state);
    }
    void DrawIcon(Graphics graphics, Color ink) {
        using (Pen pen = new Pen(ink, 1.6f) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round }) {
            switch (Name) {
                case "矩形":
                    graphics.DrawRectangle(pen, 2, 3, 14, 12);
                    break;
                case "箭头":
                    graphics.DrawLine(pen, 3, 15, 15, 3);
                    graphics.DrawLines(pen, new[] { new Point(9, 3), new Point(15, 3), new Point(15, 9) });
                    break;
                case "画笔":
                    graphics.DrawPolygon(pen, new[] { new Point(2, 16), new Point(3, 11), new Point(13, 1), new Point(17, 5), new Point(7, 15) });
                    graphics.DrawLine(pen, 11, 3, 15, 7);
                    break;
                case "文字":
                    graphics.DrawLine(pen, 3, 3, 15, 3);
                    graphics.DrawLine(pen, 9, 3, 9, 15);
                    break;
                case "颜色":
                    using (Brush brush = new SolidBrush(swatch)) graphics.FillEllipse(brush, 2, 2, 14, 14);
                    using (Pen ring = new Pen(Color.FromArgb(150, ink))) graphics.DrawEllipse(ring, 2, 2, 14, 14);
                    break;
                case "撤销":
                    graphics.DrawLines(pen, new[] { new Point(7, 2), new Point(3, 6), new Point(7, 10) });
                    graphics.DrawLine(pen, 3, 6, 11, 6);
                    graphics.DrawArc(pen, 6, 6, 10, 10, -90, 180);
                    graphics.DrawLine(pen, 11, 16, 6, 16);
                    break;
                case "取消":
                    graphics.DrawLine(pen, 4, 4, 14, 14);
                    graphics.DrawLine(pen, 4, 14, 14, 4);
                    break;
                case "完成":
                    graphics.DrawLines(pen, new[] { new Point(2, 9), new Point(7, 14), new Point(16, 4) });
                    break;
            }
        }
    }
}
