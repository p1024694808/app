"""Offline IPA configuration for the Buick Control 1.6.2 unsigned build."""
import hashlib
import os
from pathlib import Path
import plistlib
import sys
import tempfile
from zipfile import ZipFile

BASE = 'BuickControl-1.6.2-unsigned.ipa'
EXPECTED = 'dadf1b3a8bc0e90c2e169e88b5dc9f1be1806dd9f6b7eb421fe8717e728e78a9'
GROUPS = tuple('group.c767dc3aff9387cf.' + str(n) for n in range(1, 6))
APP = 'Payload/App.app/'
FILES = (APP + 'Info.plist', APP + 'PlugIns/VehicleWidget.appex/Info.plist')
KEY = 'BuickWidgetAppGroup'


def export_ipa(group, target):
    if group not in GROUPS:
        raise ValueError('请选择已确认专用的共享组')
    base = Path(getattr(sys, '_MEIPASS', Path(__file__).resolve().parents[1] / 'dist')) / BASE
    if hashlib.sha256(base.read_bytes()).hexdigest() != EXPECTED:
        raise ValueError('内置安装包校验失败')
    target = Path(target)
    if target.suffix.lower() != '.ipa' or target.resolve() == base.resolve():
        raise ValueError('请另存为新的 IPA 文件')
    if target.exists():
        raise FileExistsError('文件已存在，请换一个文件名')
    with tempfile.TemporaryDirectory(dir=target.parent) as work:
        temp = Path(work) / 'configured.ipa'
        with ZipFile(base) as original:
            with ZipFile(temp, 'w') as output:
                for entry in original.infolist():
                    data = original.read(entry)
                    if entry.filename in FILES:
                        info = plistlib.loads(data)
                        info[KEY] = group
                        data = plistlib.dumps(info, fmt=plistlib.FMT_BINARY, sort_keys=False)
                    from copy import copy
                    output.writestr(copy(entry), data)
            with ZipFile(temp) as check:
                if check.testzip() or check.namelist() != original.namelist():
                    raise ValueError('IPA 文件完整性校验失败')
                for name in original.namelist():
                    if name in FILES:
                        expected = plistlib.loads(original.read(name))
                        expected[KEY] = group
                        if plistlib.loads(check.read(name)) != expected:
                            raise ValueError('共享组配置校验失败')
                    elif check.read(name) != original.read(name):
                        raise ValueError('安装包内容校验失败')
        if os.name == 'nt':
            temp.rename(target)
        else:
            os.link(temp, target)


def main():
    import tkinter as tk
    from tkinter import ttk, filedialog, messagebox
    root = tk.Tk()
    root.title('别克 Control  ·  小组件配置')
    root.resizable(False, False)
    panel = ttk.Frame(root, padding=24)
    panel.pack()
    def label(text, size=10, color='#41516a'):
        ttk.Label(panel, text=text, font=('Microsoft YaHei UI', size), foreground=color,
                  wraplength=480, justify='left').pack(anchor='w', pady=5)
    label('BUICK   /   CONTROL     1.6.2   ·   12', 10, '#2163be')
    label('小组件共享组', 17, '#102443')
    label('下列组来自上次签名。请先向签名提供方确认哪一组由本应用专用。同组应用可能读取车况、车模和车控回执。')
    selected = tk.StringVar()
    confirmed = tk.BooleanVar()
    combo = ttk.Combobox(panel, values=GROUPS, state='readonly', textvariable=selected,
                         font=('Consolas', 12), width=42)
    combo.pack(fill='x', pady=10)
    def refresh(*args):
        save.config(state='normal' if selected.get() in GROUPS and confirmed.get() else 'disabled')
    def export():
        if not confirmed.get() or selected.get() not in GROUPS:
            return
        group = selected.get()
        name = filedialog.asksaveasfilename(defaultextension='.ipa', filetypes=[('IPA', '*.ipa')],
                    initialfile='BuickControl-1.6.2-group' + group[-1] + '-unsigned.ipa')
        if not name:
            return
        try:
            export_ipa(group, name)
        except Exception as err:
            messagebox.showerror('导出失败', str(err))
            return
        messagebox.showinfo('已校验主程序和小组件', f'{group}\n{name}\n\n请用全能签保留小组件扩展并签名，安装后打开 App 刷新车况。')
    ttk.Checkbutton(panel, text='已确认所选组供本应用专用', variable=confirmed, command=refresh).pack(anchor='w')
    combo.bind('<<ComboboxSelected>>', lambda event: (confirmed.set(False), refresh()))
    label('仅在本机生成未签名 IPA，无需证书或密码。不会授予新的权限，也不会修改手机上已安装的版本。')
    save = ttk.Button(panel, text='导出并校验 IPA', command=export, state='disabled', padding=9)
    save.pack(fill='x', pady=8)
    root.mainloop()


if __name__ == '__main__':
    main()
