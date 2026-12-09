import base64
import datetime
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import struct
import sys
import tkinter as tk
from tkinter import messagebox, simpledialog, ttk
import urllib.error
import urllib.request

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

DEFAULT_SERVER_URL = "http://47.97.90.134:65535"
VIN_RE = re.compile(r"^[A-HJ-NPR-Z0-9]{17}$")


def encode_segment(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def issue_code(private_key: Ed25519PrivateKey, days: int, max_devices: int = 1, locked_vin: str = "") -> tuple[str, str]:
    if not 1 <= days <= 3650:
        raise ValueError("使用天数必须是 1 到 3650 之间的整数")
    if not 1 <= max_devices <= 20:
        raise ValueError("最大设备数必须是 1 到 20 之间的整数")
    vin_clean = (locked_vin or "").strip().upper()
    if vin_clean:
        if not VIN_RE.match(vin_clean):
            raise ValueError("指定车架号必须是 17 位有效 VIN（不含 I/O/Q），或留空自动首绑")
        flags = 1
        vin_bytes = vin_clean.encode("ascii")
    else:
        flags = 0
        vin_bytes = b"\x00" * 17

    code_id_bytes = secrets.token_bytes(16)
    payload = struct.pack(">HBB", days, max_devices, flags) + code_id_bytes + vin_bytes
    assert len(payload) == 37
    unsigned = "B3D2." + encode_segment(payload)
    sig = private_key.sign(unsigned.encode("ascii"))
    return unsigned + "." + encode_segment(sig), code_id_bytes.hex()


def public_key_setting(private_key: Ed25519PrivateKey) -> str:
    public = private_key.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return base64.b64encode(public).decode("ascii")


def load_or_create_key(path: Path, password: str) -> Ed25519PrivateKey:
    pwd = password.encode("utf-8")
    if path.exists():
        private_key = serialization.load_pem_private_key(path.read_bytes(), pwd)
        if not isinstance(private_key, Ed25519PrivateKey):
            raise ValueError("签名密钥格式不正确")
        return private_key
    private_key = Ed25519PrivateKey.generate()
    encrypted = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.BestAvailableEncryption(pwd),
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as f:
        f.write(encrypted)
        f.flush()
        os.fsync(f.fileno())
    return private_key


def fmt_ts(ms) -> str:
    if not ms:
        return "--"
    try:
        dt = datetime.datetime.fromtimestamp(int(ms) / 1000.0)
        return dt.strftime("%Y-%m-%d %H:%M")
    except Exception:
        return "--"


def admin_http(server_url: str, admin_secret: str, method: str, api_path: str, payload=None) -> dict:
    base = (server_url or "").strip().rstrip("/")
    if not base.startswith(("http://", "https://")):
        raise ValueError("服务器地址必须以 http:// 或 https:// 开头")
    if not admin_secret.strip():
        raise ValueError("请先填写管理密钥 (LICENSE_ADMIN_SECRET)")
    data = None
    headers = {
        "X-Admin-Secret": admin_secret.strip(),
        "Accept": "application/json",
    }
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + api_path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            obj = json.loads(raw)
            raise RuntimeError(obj.get("message") or f"HTTP {e.code}")
        except json.JSONDecodeError:
            raise RuntimeError(f"HTTP {e.code}: {raw[:160]}")
    except Exception as e:
        raise RuntimeError(f"连接授权服务器失败：{e}")


def resolve_portable_data_dir() -> Path:
    override = os.environ.get("BUICK_ISSUER_DATA_DIR", "").strip()
    if override:
        base_dir = Path(override)
    elif getattr(sys, "frozen", False):
        base_dir = Path(sys.executable).resolve().parent / "data"
    else:
        base_dir = Path(__file__).resolve().parent / "data"
    base_dir.mkdir(parents=True, exist_ok=True)

    # Auto-migrate from legacy %LOCALAPPDATA%\BuickLicenseIssuer if portable dir has no key yet
    legacy_dir = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "BuickLicenseIssuer"
    if legacy_dir.exists():
        for fname in ("issuer-key.pem", "admin-config.json"):
            dst = base_dir / fname
            src = legacy_dir / fname
            if not dst.exists() and src.exists():
                try:
                    shutil.copy2(src, dst)
                except Exception:
                    pass
    return base_dir


class IssuerApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.private_key = None
        self.app_dir = resolve_portable_data_dir()
        self.key_path = self.app_dir / "issuer-key.pem"
        self.cfg_path = self.app_dir / "admin-config.json"

        self.days = tk.StringVar(value="30")
        self.max_devices = tk.StringVar(value="1")
        self.locked_vin = tk.StringVar(value="")
        self.code = tk.StringVar(value="")
        self.last_code_id = tk.StringVar(value="")
        self.status = tk.StringVar(value=f"绿色便携模式 · 私钥目录：{self.app_dir}（整夹拷贝即可换电脑使用）")

        self.server_url = tk.StringVar(value=DEFAULT_SERVER_URL)
        self.admin_secret = tk.StringVar(value="")
        self.admin_status = tk.StringVar(value="填写服务器地址与管理密钥后，点击「刷新列表」管理所有已激活授权")
        self._load_admin_cfg()

        root.title("君越 3D 车控授权管理终端 (B3D2 Ed25519)")
        root.minsize(780, 480)
        root.columnconfigure(0, weight=1)
        root.rowconfigure(0, weight=1)

        nb = ttk.Notebook(root)
        nb.grid(sticky="nsew", padx=10, pady=10)

        # ---- Tab 1: Issue Serial Codes ----
        tab_issue = ttk.Frame(nb, padding=16)
        nb.add(tab_issue, text=" 1. 签发序列码 ")
        tab_issue.columnconfigure(1, weight=1)

        ttk.Label(tab_issue, text="有效天数 (首次激活起算)").grid(row=0, column=0, sticky="w", pady=5)
        ttk.Spinbox(tab_issue, from_=1, to=3650, textvariable=self.days, width=12).grid(row=0, column=1, sticky="w", pady=5)

        ttk.Label(tab_issue, text="最大绑定设备数 (推荐 1)").grid(row=1, column=0, sticky="w", pady=5)
        ttk.Spinbox(tab_issue, from_=1, to=10, textvariable=self.max_devices, width=12).grid(row=1, column=1, sticky="w", pady=5)

        ttk.Label(tab_issue, text="锁定 17 位 VIN (可选)").grid(row=2, column=0, sticky="w", pady=5)
        ttk.Entry(tab_issue, textvariable=self.locked_vin, width=28).grid(row=2, column=1, sticky="ew", pady=5)
        ttk.Label(tab_issue, text="留空则首次绑定实车时自动锁定该车 VIN").grid(row=2, column=2, sticky="w", padx=(10, 0))

        ttk.Label(tab_issue, text="生成的 B3D2 序列码").grid(row=3, column=0, sticky="w", pady=(14, 4))
        ttk.Entry(tab_issue, textvariable=self.code, state="readonly").grid(row=4, column=0, columnspan=3, sticky="ew", pady=(0, 8))

        btn_bar = ttk.Frame(tab_issue)
        btn_bar.grid(row=5, column=0, columnspan=3, sticky="ew", pady=8)
        ttk.Button(btn_bar, text="生成新序列码", command=self.generate).pack(side="left", padx=(0, 8))
        ttk.Button(btn_bar, text="复制序列码", command=self.copy_code).pack(side="left", padx=(0, 8))
        ttk.Button(btn_bar, text="复制部署公钥 (LICENSE_PUBLIC_KEY)", command=self.copy_public_key).pack(side="right")

        ttk.Label(tab_issue, textvariable=self.status, wraplength=720, foreground="#1d4ed8").grid(
            row=6, column=0, columnspan=3, sticky="w", pady=(12, 0)
        )
        ttk.Label(
            tab_issue,
            text=f"私钥文件位置：{self.key_path}（请妥善备份此文件与密码，丢失将无法用同公钥继续签发）",
            wraplength=720,
            foreground="#64748b",
        ).grid(row=7, column=0, columnspan=3, sticky="w", pady=(10, 0))

        # ---- Tab 2: Remote Admin & Revocation ----
        tab_admin = ttk.Frame(nb, padding=14)
        nb.add(tab_admin, text=" 2. 远程管理 / 吊销 / 续期 ")
        tab_admin.columnconfigure(1, weight=1)
        tab_admin.rowconfigure(2, weight=1)

        cfg_bar = ttk.Frame(tab_admin)
        cfg_bar.grid(row=0, column=0, columnspan=2, sticky="ew", pady=(0, 8))
        cfg_bar.columnconfigure(1, weight=1)
        cfg_bar.columnconfigure(3, weight=1)
        ttk.Label(cfg_bar, text="授权服务器").grid(row=0, column=0, sticky="w", padx=(0, 6))
        ttk.Entry(cfg_bar, textvariable=self.server_url).grid(row=0, column=1, sticky="ew", padx=(0, 12))
        ttk.Label(cfg_bar, text="管理密钥").grid(row=0, column=2, sticky="w", padx=(0, 6))
        ttk.Entry(cfg_bar, textvariable=self.admin_secret, show="*").grid(row=0, column=3, sticky="ew", padx=(0, 8))
        ttk.Button(cfg_bar, text="刷新列表", command=self.refresh_admin_list).grid(row=0, column=4)

        act_bar = ttk.Frame(tab_admin)
        act_bar.grid(row=1, column=0, columnspan=2, sticky="ew", pady=(0, 8))
        ttk.Button(act_bar, text="远程吊销选中", command=self.revoke_selected).pack(side="left", padx=(0, 6))
        ttk.Button(act_bar, text="按序列码预吊销", command=self.pre_revoke_code).pack(side="left", padx=(0, 6))
        ttk.Button(act_bar, text="恢复授权", command=self.unrevoke_selected).pack(side="left", padx=(0, 6))
        ttk.Button(act_bar, text="延长天数", command=self.extend_selected).pack(side="left", padx=(0, 6))
        ttk.Button(act_bar, text="解绑设备(换机)", command=self.unbind_selected).pack(side="left")

        cols = ("id", "status", "vin", "devices", "activated", "expires", "remain", "note")
        self.tree = ttk.Treeview(tab_admin, columns=cols, show="headings", height=12)
        headers = [
            ("id", "序列码 ID", 130),
            ("status", "状态", 68),
            ("vin", "绑定 VIN", 135),
            ("devices", "设备数", 58),
            ("activated", "首次激活", 115),
            ("expires", "到期时间", 115),
            ("remain", "剩余天", 56),
            ("note", "备注", 110),
        ]
        for col, title, width in headers:
            self.tree.heading(col, text=title)
            self.tree.column(col, width=width, anchor="center" if col in ("status", "devices", "remain") else "w")
        self.tree.grid(row=2, column=0, columnspan=2, sticky="nsew")

        ttk.Label(tab_admin, textvariable=self.admin_status, wraplength=720, foreground="#1d4ed8").grid(
            row=3, column=0, columnspan=2, sticky="w", pady=(8, 0)
        )

    def _load_admin_cfg(self):
        try:
            if self.cfg_path.exists():
                cfg = json.loads(self.cfg_path.read_text("utf-8"))
                if cfg.get("server_url"):
                    self.server_url.set(cfg["server_url"])
        except Exception:
            pass

    def _save_admin_cfg(self):
        try:
            self.app_dir.mkdir(parents=True, exist_ok=True)
            self.cfg_path.write_text(json.dumps({"server_url": self.server_url.get().strip()}, indent=2), "utf-8")
        except Exception:
            pass

    def unlock(self) -> bool:
        if self.private_key is not None:
            return True
        is_new = not self.key_path.exists()
        prompt = "首次使用，请设置至少 12 位密钥保护密码：" if is_new else "请输入签名密钥保护密码："
        password = simpledialog.askstring("解锁签名私钥", prompt, show="*", parent=self.root)
        if not password:
            return False
        if is_new:
            if len(password) < 12:
                messagebox.showerror("密码太短", "保护密码至少需要 12 个字符。", parent=self.root)
                return False
            confirm = simpledialog.askstring("确认密码", "请再次输入密钥保护密码：", show="*", parent=self.root)
            if password != confirm:
                messagebox.showerror("两次不一致", "两次输入的密码不一致。", parent=self.root)
                return False
        try:
            self.private_key = load_or_create_key(self.key_path, password)
        except Exception:
            messagebox.showerror("解锁失败", "无法解锁签名密钥，请核对密码和密钥文件。", parent=self.root)
            return False
        self.status.set("签名私钥已解锁。请务必备份私钥文件与保护密码。")
        return True

    def generate(self):
        try:
            days = int(self.days.get())
            max_dev = int(self.max_devices.get())
            vin = self.locked_vin.get().strip().upper()
            if not 1 <= days <= 3650:
                raise ValueError("有效天数必须在 1~3650 之间")
            if not 1 <= max_dev <= 20:
                raise ValueError("最大设备数必须在 1~20 之间")
            if vin and not VIN_RE.match(vin):
                raise ValueError("指定车架号必须是 17 位有效 VIN，或留空")
        except ValueError as err:
            messagebox.showerror("参数错误", str(err), parent=self.root)
            return
        if self.unlock():
            serial, code_id = issue_code(self.private_key, days, max_dev, vin)
            self.code.set(serial)
            self.last_code_id.set(code_id)
            vin_tip = f" | 锁定 VIN: {vin}" if vin else " | 首次绑车自动锁 VIN"
            self.status.set(f"已签发 {days} 天序列码（限 {max_dev} 台设备{vin_tip}），ID={code_id[:12]}…")

    def copy(self, value: str):
        self.root.clipboard_clear()
        self.root.clipboard_append(value)

    def copy_code(self):
        if self.code.get():
            self.copy(self.code.get())
            self.status.set("B3D2 序列码已复制到剪贴板。")

    def copy_public_key(self):
        if self.unlock():
            pk = public_key_setting(self.private_key)
            self.copy(pk)
            self.status.set("部署公钥 (LICENSE_PUBLIC_KEY) 已复制到剪贴板，请配置到 CentOS 服务器！")

    def _selected_id(self) -> str:
        sel = self.tree.selection()
        if not sel:
            messagebox.showinfo("提示", "请先在列表中选中一条序列码记录。", parent=self.root)
            return ""
        return self.tree.item(sel[0], "values")[0]

    def refresh_admin_list(self):
        self._save_admin_cfg()
        try:
            res = admin_http(self.server_url.get(), self.admin_secret.get(), "GET", "/api/admin/licenses")
        except Exception as err:
            messagebox.showerror("查询失败", str(err), parent=self.root)
            return
        for row in self.tree.get_children():
            self.tree.delete(row)
        st_map = {"active": "正常", "revoked": "已吊销", "expired": "已到期", "pending": "未激活"}
        items = res.get("items") or []
        for it in items:
            devs = it.get("devices") or []
            max_d = it.get("maxDevices") or 1
            self.tree.insert(
                "",
                "end",
                values=(
                    it.get("id", ""),
                    st_map.get(it.get("status"), it.get("status", "")),
                    it.get("boundVin") or it.get("lockedVin") or "--",
                    f"{len(devs)}/{max_d}",
                    fmt_ts(it.get("activatedAt")),
                    fmt_ts(it.get("expiresAt")),
                    it.get("remainingDays", 0),
                    it.get("note") or "",
                ),
            )
        self.admin_status.set(f"已同步服务器记录：共 {len(items)} 条序列码。")

    def revoke_selected(self):
        cid = self._selected_id()
        if not cid:
            return
        reason = simpledialog.askstring("远程吊销", f"确认吊销 {cid[:12]}…？可填写吊销原因（选填）：", parent=self.root)
        if reason is None:
            return
        try:
            admin_http(self.server_url.get(), self.admin_secret.get(), "POST", "/api/admin/revoke", {"id": cid, "note": reason})
            self.admin_status.set(f"已远程吊销序列码 {cid[:12]}…（客户端将在下次校验立即锁定）")
            self.refresh_admin_list()
        except Exception as err:
            messagebox.showerror("吊销失败", str(err), parent=self.root)

    def pre_revoke_code(self):
        raw = simpledialog.askstring("按序列码预吊销", "粘贴完整 B3D2 序列码或 32 位 ID（未激活也可提前作废）：", parent=self.root)
        if not raw or not raw.strip():
            return
        reason = simpledialog.askstring("吊销备注", "可填写吊销原因（选填）：", parent=self.root)
        if reason is None:
            return
        try:
            admin_http(self.server_url.get(), self.admin_secret.get(), "POST", "/api/admin/revoke", {"code": raw.strip(), "note": reason})
            self.admin_status.set("已成功吊销该序列码！")
            self.refresh_admin_list()
        except Exception as err:
            messagebox.showerror("吊销失败", str(err), parent=self.root)

    def unrevoke_selected(self):
        cid = self._selected_id()
        if not cid:
            return
        try:
            admin_http(self.server_url.get(), self.admin_secret.get(), "POST", "/api/admin/unrevoke", {"id": cid})
            self.admin_status.set(f"已恢复序列码 {cid[:12]}… 的使用权限。")
            self.refresh_admin_list()
        except Exception as err:
            messagebox.showerror("恢复失败", str(err), parent=self.root)

    def extend_selected(self):
        cid = self._selected_id()
        if not cid:
            return
        add_days = simpledialog.askinteger("延长授权天数", f"为 {cid[:12]}… 增加多少天（1~3650）：", minvalue=1, maxvalue=3650, initialvalue=30, parent=self.root)
        if not add_days:
            return
        try:
            admin_http(self.server_url.get(), self.admin_secret.get(), "POST", "/api/admin/extend", {"id": cid, "addDays": add_days})
            self.admin_status.set(f"已为序列码 {cid[:12]}… 延长 {add_days} 天。")
            self.refresh_admin_list()
        except Exception as err:
            messagebox.showerror("延期失败", str(err), parent=self.root)

    def unbind_selected(self):
        cid = self._selected_id()
        if not cid:
            return
        if not messagebox.askyesno("解绑设备 / 换机", f"确认清空 {cid[:12]}… 的已绑定设备记录，允许用户在新手机重新激活？", parent=self.root):
            return
        try:
            admin_http(self.server_url.get(), self.admin_secret.get(), "POST", "/api/admin/unbind", {"id": cid})
            self.admin_status.set(f"已解绑 {cid[:12]}…，用户可在新设备重新激活。")
            self.refresh_admin_list()
        except Exception as err:
            messagebox.showerror("解绑失败", str(err), parent=self.root)


def main():
    if "--self-test" in sys.argv:
        key = Ed25519PrivateKey.generate()
        serial, cid = issue_code(key, 30, 1, "LSGZJ55L9SS006962")
        unsigned, sig = serial.rsplit(".", 1)
        pad = "=" * ((4 - len(sig) % 4) % 4)
        key.public_key().verify(base64.urlsafe_b64decode(sig + pad), unsigned.encode("ascii"))
        print("SELF_TEST_OK", cid, len(serial))
        return
    root = tk.Tk()
    IssuerApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
