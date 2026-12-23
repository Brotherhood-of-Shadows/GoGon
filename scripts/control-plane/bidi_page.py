"""A headed Firefox driven as a plain desktop application — no remote protocol at all.

One module owns everything engine-specific: launching the browser, reading its cookie store,
capturing its window, and moving the mouse. Everything else in this directory is
engine-agnostic and only ever sees a ``FirefoxSession``.

The browser runs headed on a real X display and is never given ``--remote-debugging-port``:
Cloudflare scores a Firefox whose remote listener is open as a remote agent and never
resolves its challenge, however the pointer arrives, while a plain Firefox passes with the
owner's own hand. So every interaction goes through the display itself: the window is found
by its pid, captured with ImageMagick's ``import``, and clicked with python-xlib's XTEST,
the same input stack a physical mouse uses. The only dependencies are ``python-xlib`` and
the ``import`` binary; cookies are read from the profile's ``cookies.sqlite``.
"""

import asyncio
import os
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path

from browser_identity import ACCEPT_LANGUAGE, USER_AGENT

# The profile preferences: the capture's language list and locale, and the quiet defaults a
# throwaway verification profile should carry (no telemetry, no signon prompts). The User-Agent
# override keeps the reported identity identical to browserIdentity.mjs on any build.
PROFILE_PREFS = (
    f'user_pref("general.useragent.override", "{USER_AGENT}");',
    'user_pref("intl.accept_languages", "en-US,en,pt-BR,pt");',
    'user_pref("general.useragent.locale", "en-US");',
    'user_pref("app.update.enabled", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("signon.rememberSignons", false);',
)
# The window waits for the browser to map it, the challenge to render and the first frames to
# settle before the first screenshot, and the screenshot itself waits for the import binary.
WINDOW_WAIT_SECONDS = 30
IMPORT_TIMEOUT_SECONDS = 10


def _proxy_prefs(proxy: str | None) -> tuple[str, ...]:
    """Firefox has no proxy switch; a validated ``socks5://host:port`` becomes profile prefs."""
    if not proxy:
        return ()
    host, port = proxy.removeprefix("socks5://").rsplit(":", 1)
    return ('user_pref("network.proxy.type", 1);',
            f'user_pref("network.proxy.socks", "{host}");',
            f'user_pref("network.proxy.socks_port", {int(port)});',
            'user_pref("network.proxy.socks_version", 5);',
            'user_pref("network.proxy.socks_remote_dns", true);')


def _area(window) -> int:
    """A window's area, zero when it is already gone; the scan reads windows that unmap."""
    try:
        geometry = window.get_geometry()
    except Exception:
        return 0
    return max(0, geometry.width) * max(0, geometry.height)


class FirefoxError(RuntimeError):
    """The browser or the display refused what was asked, with its own text."""


class FirefoxSession:
    """One headed Firefox on a real display, driven through the display's own input stack.

    Blocking calls (screenshot, window lookup, cookie read) run on the caller's worker
    thread and are awaited through ``asyncio.to_thread``, so the helpers stay plain
    ``async def`` with no blocking call in the event loop.
    """

    def __init__(self, browser_path: str, profile_directory: Path, *, width: int = 1280, height: int = 900,
                 proxy: str | None = None):
        self.browser_path = browser_path
        self.profile_directory = Path(profile_directory)
        self.width = width
        self.height = height
        self.proxy = proxy
        self.process = None
        self._x = None
        self._window = None

    # --- launch ---

    def start(self, url: str) -> "FirefoxSession":
        """Launch Firefox with ``url`` and return the session once the window is mapped."""
        self.profile_directory.mkdir(parents=True, exist_ok=True)
        (self.profile_directory / "user.js").write_text(
            "\n".join((*PROFILE_PREFS, *_proxy_prefs(self.proxy))) + "\n")
        arguments = ["--no-remote", "--profile", str(self.profile_directory),
                     "--width", str(self.width), "--height", str(self.height), url]
        # X11 always: under Wayland Hyprland the window lands on the compositor and is
        # invisible to Xlib's window scan, while under X11 it is an ordinary X window.
        self.process = subprocess.Popen(
            [self.browser_path, *arguments],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env={**os.environ, "MOZ_ENABLE_WAYLAND": "0", "MOZ_DISABLE_RDD_SANDBOX": "1"})
        return self

    def window(self):
        """The Firefox window on the display, or a clear failure when none appeared."""
        if self.process.poll() is not None:
            raise FirefoxError(f"Firefox exited with code {self.process.returncode}")
        if self._window is not None:
            return self._window
        from Xlib import X, display
        self._x = display.Display()
        pid_atom = self._x.intern_atom("_NET_WM_PID", True)
        name_atom = self._x.intern_atom("_NET_WM_NAME", True)
        deadline = time.monotonic() + WINDOW_WAIT_SECONDS
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise FirefoxError(f"Firefox exited with code {self.process.returncode}")
            candidates = []
            for window in self._x.screen().root.query_tree().children:
                # Windows come and go between the tree query and the read, so a window that
                # is already gone is skipped rather than ending the scan.
                try:
                    if window.get_attributes().map_state != X.IsViewable:
                        continue
                    pid = window.get_full_property(pid_atom, X.AnyPropertyType)
                except Exception:
                    continue
                if not pid or not pid.value or int(pid.value[0]) != self.process.pid:
                    continue
                candidates.append(window)
            if candidates:
                # The largest viewable window of the pid is the browser frame: Firefox also maps
                # a 10x10 helper, and capturing or clicking that one would aim at nothing.
                largest = max(candidates, key=lambda item: _area(item))
                self._window = _XWindow(self._x, largest, self.process.pid)
                return self._window
            time.sleep(0.2)
        raise FirefoxError("Firefox window did not appear")

    # --- page reads ---

    async def save_screenshot(self, path: str) -> None:
        """Capture the window as PNG at ``path`` through the display's own screenshot tool."""
        window = await asyncio.to_thread(self.window)
        await asyncio.to_thread(window.screenshot, Path(path))

    def cookies(self) -> list[dict]:
        """The profile's cookies as plain dicts (name, value, domain, path, secure, httpOnly).

        Firefox writes the cookie database on a timer and keeps the newest rows in the WAL, so
        the read goes through a copy that includes the WAL, and an unreadable database is an
        empty list: a page that has not set its cookies yet is a normal state, not a failure.
        """
        database = self.profile_directory / "cookies.sqlite"
        if not database.is_file():
            return []
        import tempfile
        try:
            with tempfile.TemporaryDirectory(prefix="gogon-cookies-") as staging:
                for suffix in ("", "-wal", "-shm"):
                    source = Path(str(database) + suffix)
                    if source.is_file():
                        shutil.copyfile(source, Path(staging) / source.name)
                connection = sqlite3.connect(f"file:{Path(staging) / 'cookies.sqlite'}?mode=ro", uri=True)
                try:
                    rows = connection.execute(
                        "SELECT name, value, host, path, isSecure, isHttpOnly FROM moz_cookies").fetchall()
                finally:
                    connection.close()
        except sqlite3.Error:
            return []
        return [{"name": name, "value": value or "", "domain": domain, "path": path or "/",
                 "secure": bool(secure), "httpOnly": bool(http_only)}
                for name, value, domain, path, secure, http_only in rows]

    async def viewport_size(self) -> tuple[int, int]:
        """The window's client size, so pointer coordinates stay inside the page."""
        window = await asyncio.to_thread(self.window)
        return await asyncio.to_thread(window.geometry)

    async def title(self) -> str:
        """The window's own title, the only page-level state the display exposes.

        A challenge and the page behind it always differ in title, so a caller can tell them
        apart without a page channel. An unreadable title is empty, never an error.
        """
        try:
            window = await asyncio.to_thread(self.window)
        except Exception:
            return ""
        return await asyncio.to_thread(window.title)

    # --- pointer ---

    async def move(self, x: float, y: float, duration_ms: int) -> None:
        """Move the real pointer to a window-relative point, over ``duration_ms``."""
        window = await asyncio.to_thread(self.window)
        await asyncio.to_thread(window.move, float(x), float(y), max(0, int(duration_ms)))

    async def press(self, x: float, y: float) -> None:
        """Press and release the real left button at a window-relative point."""
        window = await asyncio.to_thread(self.window)
        await asyncio.to_thread(window.click, float(x), float(y))

    def stop(self) -> None:
        """Close the browser and the display connection, never raising out of cleanup."""
        if self.process is not None:
            try:
                self.process.terminate()
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
            except OSError:
                pass
        if self._x is not None:
            try:
                self._x.close()
            except Exception:
                pass


class _XWindow:
    """The one Firefox window: its geometry, capture, and real-pointer actions."""

    def __init__(self, x, window, pid):
        self._x = x
        self._window = window
        self._pid = pid
        self._name_atom = x.intern_atom("_NET_WM_NAME", True)

    def geometry(self) -> tuple[int, int]:
        """The page's client size, the frame's own when no child carries the page."""
        geometry = self.client_window().get_geometry()
        width = max(1, geometry.width)
        height = max(1, geometry.height)
        return width, height

    def origin(self) -> tuple[int, int]:
        """The client window's top-left in root coordinates, so pointer math lands on the page."""
        translate = self._x.screen().root.translate_coords(self.client_window(), 0, 0)
        return translate.x, translate.y

    def client_window(self):
        """The window whose pixels are the page's, which is not always the pid's own window.

        A reparenting window manager hands Firefox a frame and leaves the page in a child, so
        capturing or clicking the frame reads the border and aims the pointer beside the page.
        The child that carries the page is the largest viewable descendant of the pid's window;
        with none, the pid's window is already the client.
        """
        from Xlib import X
        pid_atom = self._x.intern_atom("_NET_WM_PID", True)
        best = None
        best_area = 0
        for child in self._window.query_tree().children:
            try:
                if child.get_attributes().map_state != X.IsViewable:
                    continue
                pid = child.get_full_property(pid_atom, X.AnyPropertyType)
            except Exception:
                continue
            if pid and pid.value and int(pid.value[0]) != self._pid:
                continue
            area = _area(child)
            if area > best_area:
                best, best_area = child, area
        if best is None:
            return self._window
        # A child much smaller than the frame is a panel, not the page: keep the frame then.
        return best if best_area * 2 >= max(1, _area(self._window)) else self._window

    def title(self) -> str:
        """The window's own title as text, empty when it carries none."""
        from Xlib import X
        try:
            property_ = self._window.get_full_property(self._x.intern_atom("_NET_WM_NAME", True),
                                                       X.AnyPropertyType)
        except Exception:
            return ""
        if not property_ or not property_.value:
            return ""
        return bytes(property_.value).decode("utf-8", "replace")

    def screenshot(self, path: Path) -> None:
        """Write the client window's pixels to ``path`` with ImageMagick's import.

        Capturing the frame instead of the client hands back the window manager's border and
        titlebar, which neither a template nor a pointer coordinate accounts for.
        """
        import_path = shutil.which("import")
        if import_path is None:
            raise FirefoxError("ImageMagick import is unavailable")
        # ImageMagick 7 parses ``import`` options only up to the first non-option argument, so
        # every option must precede the filename and the filename must come last.
        # -window takes the window's own pixels; no display offset is needed and the capture
        # is exactly the window, so screenshot coordinates are window-relative.
        subprocess.run([import_path, "-display", os.environ.get("DISPLAY", ""),
                        "-silent", "-window", str(self.client_window().id), str(path)],
                       check=True, capture_output=True, timeout=IMPORT_TIMEOUT_SECONDS)

    def move(self, x: float, y: float, duration_ms: int) -> None:
        """Warp the pointer to a window-relative point; XTEST carries no travel curve, so a
        short sleep per step is what gives the trajectory its cadence."""
        offset_x, offset_y = self.origin()
        # Display.warp_pointer is relative; only the root window's takes absolute coordinates.
        self._x.screen().root.warp_pointer(int(round(offset_x + x)), int(round(offset_y + y)))
        self._x.flush()
        if duration_ms:
            time.sleep(duration_ms / 1000)

    def click(self, x: float, y: float) -> None:
        """Press and release the real left button, one button press one motion event later.

        A bare press at the current cursor is indistinguishable from a click that never moved:
        the pointer event is sent first so the window receives the motion before the buttons.
        python-xlib exposes XTEST only as ``fake_input``, so the press and release are its
        ButtonPress/ButtonRelease events on button 1.
        """
        from Xlib import X
        from Xlib.ext import xtest
        self.move(x, y, 0)
        xtest.fake_input(self._x, X.ButtonPress, 1)
        time.sleep(0.05)
        xtest.fake_input(self._x, X.ButtonRelease, 1)
        self._x.flush()


def user_agent() -> str:
    """The identity's User-Agent, so a caller reports exactly what GoGon replays afterwards.

    The driver has no JS channel, so the pinned identity string is the only honest answer.
    """
    return USER_AGENT


def find_browser() -> str:
    """The Firefox binary, or a clear failure when the image has none."""
    for name in ("firefox", "firefox-esr", "firefox-bin"):
        found = shutil.which(name)
        if found:
            return found
    raise FileNotFoundError("Firefox is unavailable")


def accept_language() -> str:
    """The identity's Accept-Language, re-exported for callers that read it from here."""
    return ACCEPT_LANGUAGE