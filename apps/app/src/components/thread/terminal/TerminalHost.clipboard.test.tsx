// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RenderResult } from "@testing-library/react";
import { Terminal } from "@xterm/xterm";
import { toast } from "sonner";
import { COMPACT_VIEWPORT_QUERY } from "@bb/shared-ui/hooks/use-compact-viewport";
import { POINTER_COARSE_QUERY } from "@bb/shared-ui/hooks/use-pointer-coarse";
import { appToast } from "@/components/ui/app-toast";
import { makeTerminalSession } from "@/test/fixtures/terminal-sessions";
import { TerminalHost } from "./TerminalHost";
import { markPluginFrontendsSettled } from "@/lib/plugin-frontend-boot-state";
import { settleLazyModules } from "@/test/lazy-modules";
import { registerTerminalsPlugin } from "@/test/fixtures/terminals-plugin";

const preferences = vi.hoisted(() => ({ terminalCopyOnSelect: true }));

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({ data: { generalSettings: preferences } }),
}));

vi.mock("@xterm/addon-webgl", () => {
  throw new Error("WebGL unavailable");
});

vi.mock("@bb/client-core", async (importOriginal) => {
  const original = await importOriginal<typeof import("@bb/client-core")>();
  return {
    ...original,
    TerminalWebSocketTransport: class {
      start() {}
      sendResize() {}
      setVisible() {}
      sendInput() {}
      dispose() {}
    },
  };
});

beforeEach(() => {
  markPluginFrontendsSettled();
  preferences.terminalCopyOnSelect = true;
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    measureText: (text: string) => ({ width: text.length * 9 }),
  } as unknown as CanvasRenderingContext2D);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function spyOnSuccessToasts() {
  const success = vi.fn<(message: unknown) => string>(() => "toast");
  vi.spyOn(appToast, "success").mockImplementation(success);
  vi.spyOn(toast, "success").mockImplementation(success);
  return success;
}

async function mountTerminal() {
  const open = Terminal.prototype.open;
  const opened = new Promise<Terminal>((resolve) => {
    vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
      this: Terminal,
      parent: HTMLElement,
    ) {
      open.call(this, parent);
      resolve(this);
    });
  });
  const view = render(
    <TerminalHost
      autoFocus={false}
      isPanelOpen
      session={makeTerminalSession({ status: "running" })}
    />,
  );
  const mountedTerminal = await settleLazyModules(opened);
  expect(view.container.querySelector(".xterm-screen")).not.toBeNull();
  await act(
    () =>
      new Promise<void>((resolve) => {
        mountedTerminal.write("alpha bravo", resolve);
      }),
  );
  return { terminal: mountedTerminal, view };
}

describe("clipboard in a terminal", () => {
  beforeEach(registerTerminalsPlugin);

  it("copies only the finished drag selection and shows one success notification", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const success = spyOnSuccessToasts();
    const { terminal, view } = await mountTerminal();
    const terminalScreen = view.container.querySelector(".xterm-screen");
    if (terminalScreen === null) {
      throw new Error("Expected terminal screen");
    }

    fireEvent.pointerDown(terminalScreen, { clientX: 0, clientY: 0 });
    act(() => terminal.select(0, 0, 3));
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(writeText).not.toHaveBeenCalled();
    act(() => terminal.select(0, 0, 5));
    fireEvent.pointerUp(terminalScreen, { clientX: 40, clientY: 0 });

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledExactlyOnceWith("alpha"),
    );
    expect(success).toHaveBeenCalledExactlyOnceWith("Selection copied");
  });

  it("copies a drag selection released outside the terminal", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { terminal, view } = await mountTerminal();
    const terminalScreen = view.container.querySelector(".xterm-screen");
    if (terminalScreen === null) throw new Error("Expected terminal screen");
    fireEvent.pointerDown(terminalScreen, { clientX: 0, clientY: 0 });
    act(() => terminal.select(0, 0, 5));
    fireEvent.pointerUp(document.body, { clientX: 400, clientY: 0 });
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledExactlyOnceWith("alpha"),
    );
  });

  it("does not copy selections or show notifications when disabled, while explicit Copy still works", async () => {
    preferences.terminalCopyOnSelect = false;
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const success = spyOnSuccessToasts();
    const { terminal } = await mountTerminal();
    act(() => terminal.select(0, 0, 5));
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(writeText).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    if (!terminal.textarea) throw new Error("Expected terminal textarea");
    fireEvent.keyDown(terminal.textarea, {
      key: "c",
      keyCode: 67,
      ctrlKey: true,
      shiftKey: true,
    });
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledExactlyOnceWith("alpha"),
    );
  });

  it("applies preference changes to an existing terminal without remounting", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { terminal, view } = await mountTerminal();
    preferences.terminalCopyOnSelect = false;
    view.rerender(
      <TerminalHost
        autoFocus={false}
        isPanelOpen
        session={makeTerminalSession({ status: "running" })}
      />,
    );
    act(() => terminal.select(0, 0, 5));
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(writeText).not.toHaveBeenCalled();
    preferences.terminalCopyOnSelect = true;
    view.rerender(
      <TerminalHost
        autoFocus={false}
        isPanelOpen
        session={makeTerminalSession({ status: "running" })}
      />,
    );
    act(() => terminal.select(6, 0, 5));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledExactlyOnceWith("bravo"),
    );
    expect(Terminal.prototype.open).toHaveBeenCalledTimes(1);
  });

  it("does not auto-copy selected text outside the terminal", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await mountTerminal();
    const prose = render(<p>Message text outside the terminal</p>);
    const paragraph = prose.getByText("Message text outside the terminal");
    document.getSelection()?.selectAllChildren(paragraph);
    fireEvent.pointerUp(paragraph, { button: 0 });
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(writeText).not.toHaveBeenCalled();
    document.getSelection()?.removeAllRanges();
  });

  it.each([true, false])(
    "leaves middle-click primary-selection paste native with copy-on-select=%s",
    async (enabled) => {
      preferences.terminalCopyOnSelect = enabled;
      const readText = vi.fn().mockResolvedValue("unrelated clipboard");
      const writeText = vi.fn();
      vi.stubGlobal("navigator", { clipboard: { readText, writeText } });
      const { terminal, view } = await mountTerminal();
      const onData = vi.fn();
      terminal.onData(onData);
      const terminalScreen = view.container.querySelector(".xterm-screen");
      if (terminalScreen === null || !terminal.textarea)
        throw new Error("Expected terminal screen and textarea");
      const textarea = terminal.textarea;
      textarea.blur();
      expect(fireEvent.pointerDown(terminalScreen, { button: 1 })).toBe(true);
      expect(document.activeElement).toBe(textarea);
      expect(fireEvent.pointerUp(terminalScreen, { button: 1 })).toBe(true);
      expect(
        fireEvent(
          terminalScreen,
          new MouseEvent("auxclick", {
            button: 1,
            bubbles: true,
            cancelable: true,
          }),
        ),
      ).toBe(true);
      fireEvent.paste(textarea, {
        clipboardData: { getData: () => "primary selection\n" },
      });
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(onData).toHaveBeenCalledExactlyOnceWith("primary selection\r");
      expect(readText).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
    },
  );

  it("offers Paste on an unselected terminal and reads the clipboard", async () => {
    const readText = vi.fn().mockResolvedValue("echo hello");
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const { terminal, view } = await mountTerminal();
    const paste = vi.spyOn(terminal, "paste");
    const terminalScreen = view.container.querySelector(".xterm-screen");
    if (terminalScreen === null) {
      throw new Error("Expected terminal screen");
    }

    fireEvent.contextMenu(terminalScreen);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Paste" }));

    await waitFor(() =>
      expect(paste).toHaveBeenCalledExactlyOnceWith("echo hello"),
    );
    expect(readText).toHaveBeenCalledOnce();
  });
});

const PASTE_DENIED =
  "Unable to read clipboard. Use your keyboard’s Paste action.";
const PASTE_TEXT = "echo one\necho two\n";

function stubMatchMedia(queries: readonly string[]) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: queries.includes(query),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() {
      return false;
    },
  }));
}

function stubTouchDevice() {
  stubMatchMedia([COMPACT_VIEWPORT_QUERY, POINTER_COARSE_QUERY]);
}

type DeferredClipboardRead = {
  resolve: (value: string) => void;
  reject: (reason?: unknown) => void;
};

function clipboardDenied() {
  return new DOMException("The request is not allowed", "NotAllowedError");
}

function installDeferredClipboard() {
  const pending: DeferredClipboardRead[] = [];
  const readText = vi.fn(
    () =>
      new Promise<string>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );
  vi.stubGlobal("navigator", { clipboard: { readText } });
  return pending;
}

async function settleClipboard(action: () => void) {
  await act(async () => {
    action();
  });
}

function installFrameQueue() {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
  return frames;
}

function revealPasteField(frames: FrameRequestCallback[]) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (screen.queryByRole("textbox", { name: "Text to paste" }) !== null) {
      return;
    }
    const callback = frames.shift();
    if (callback === undefined) {
      break;
    }
    act(() => callback(0));
  }
}

async function pasteField(frames: FrameRequestCallback[]) {
  revealPasteField(frames);
  return screen.findByRole("textbox", { name: "Text to paste" });
}

async function invokePaste(
  entry: "context menu" | "keyboard bar" | "ctrl+shift+v",
  terminal: Terminal,
  view: RenderResult,
) {
  if (entry === "context menu") {
    const terminalScreen = view.container.querySelector(".xterm-screen");
    if (terminalScreen === null) {
      throw new Error("Expected terminal screen");
    }
    fireEvent.contextMenu(terminalScreen);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Paste" }));
    return;
  }
  if (entry === "keyboard bar") {
    if (screen.queryByRole("button", { name: "Paste" }) === null) {
      fireEvent.click(
        await screen.findByRole("button", { name: "More terminal keys" }),
      );
    }
    fireEvent.click(await screen.findByRole("button", { name: "Paste" }));
    return;
  }
  if (terminal.textarea === null || terminal.textarea === undefined) {
    throw new Error("Expected terminal textarea");
  }
  terminal.textarea.focus();
  fireEvent.keyDown(terminal.textarea, {
    key: "V",
    code: "KeyV",
    keyCode: 86,
    ctrlKey: true,
    shiftKey: true,
  });
}

async function openTouchPasteFallback(
  entry: "keyboard bar" | "ctrl+shift+v" = "keyboard bar",
) {
  const readText = vi
    .fn()
    .mockRejectedValue(
      new DOMException("The request is not allowed", "NotAllowedError"),
    );
  vi.stubGlobal("navigator", { clipboard: { readText } });
  stubTouchDevice();
  const mounted = await mountTerminal();
  const frames = installFrameQueue();
  const error = vi.spyOn(toast, "error");
  const paste = vi.spyOn(mounted.terminal, "paste");
  await invokePaste(entry, mounted.terminal, mounted.view);
  await act(async () => {
    await Promise.resolve();
  });
  return { ...mounted, error, frames, paste, readText };
}

async function openDrawerThenStartAnotherRead() {
  const pending = installDeferredClipboard();
  stubTouchDevice();
  const mounted = await mountTerminal();
  const frames = installFrameQueue();
  const paste = vi.spyOn(mounted.terminal, "paste");
  const error = vi.spyOn(toast, "error");
  await invokePaste("keyboard bar", mounted.terminal, mounted.view);
  const first = pending[0];
  if (first === undefined) {
    throw new Error("Expected the first clipboard read");
  }
  await settleClipboard(() => {
    first.reject(clipboardDenied());
  });
  await pasteField(frames);
  await invokePaste("keyboard bar", mounted.terminal, mounted.view);
  return { ...mounted, error, frames, paste, pending };
}

describe("touch terminal paste fallback", () => {
  beforeEach(registerTerminalsPlugin);

  it.each(["keyboard bar", "ctrl+shift+v"] as const)(
    "opens the paste drawer from %s when the clipboard read is denied",
    async (entry) => {
      const { error, frames, paste, view } =
        await openTouchPasteFallback(entry);

      expect(error).not.toHaveBeenCalled();
      expect(paste).not.toHaveBeenCalled();
      expect(view.container.getAttribute("aria-hidden")).toBeNull();
      expect(view.container.hasAttribute("inert")).toBe(false);
      expect(document.body.getAttribute("aria-hidden")).toBeNull();
      expect(document.body.hasAttribute("inert")).toBe(false);

      const field = await pasteField(frames);
      expect(field).toHaveProperty("value", "");
      expect(document.activeElement).toBe(field);
      expect(
        screen.getByRole("button", { name: "Paste to terminal" }),
      ).toHaveProperty("disabled", true);
      expect(
        screen.getByRole("heading", { name: "Paste into terminal" }),
      ).toBeTruthy();
    },
  );

  it("sends the textarea text once through terminal.paste and closes", async () => {
    const { frames, paste } = await openTouchPasteFallback();
    const field = await pasteField(frames);
    fireEvent.change(field, { target: { value: PASTE_TEXT } });

    fireEvent.click(screen.getByRole("button", { name: "Paste to terminal" }));

    expect(paste).toHaveBeenCalledExactlyOnceWith(PASTE_TEXT);
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Paste into terminal" }),
      ).toBeNull(),
    );
  });

  it("opens the drawer when the clipboard API is missing", async () => {
    vi.stubGlobal("navigator", {});
    stubTouchDevice();
    const { terminal, view } = await mountTerminal();
    const frames = installFrameQueue();
    const error = vi.spyOn(toast, "error");
    const paste = vi.spyOn(terminal, "paste");

    await invokePaste("keyboard bar", terminal, view);
    await act(async () => {
      await Promise.resolve();
    });

    expect(error).not.toHaveBeenCalled();
    expect(await pasteField(frames)).toBeTruthy();
    expect(paste).not.toHaveBeenCalled();
  });

  it("drops typed text on cancel and pastes nothing", async () => {
    const { frames, paste, terminal, view } = await openTouchPasteFallback();
    const onData = vi.fn();
    terminal.onData(onData);
    const field = await pasteField(frames);
    fireEvent.change(field, { target: { value: "secret\n" } });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(paste).not.toHaveBeenCalled();
    expect(onData).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(terminal.textarea));

    await invokePaste("keyboard bar", terminal, view);
    await act(async () => {
      await Promise.resolve();
    });
    expect(await pasteField(frames)).toHaveProperty("value", "");
    expect(paste).not.toHaveBeenCalled();
  });

  it("does not paste after the session stops while the drawer is open", async () => {
    const { frames, paste, view } = await openTouchPasteFallback();
    const field = await pasteField(frames);
    fireEvent.change(field, { target: { value: PASTE_TEXT } });
    view.rerender(
      <TerminalHost
        autoFocus={false}
        isPanelOpen
        session={makeTerminalSession({ status: "exited" })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Paste to terminal" }));

    expect(paste).not.toHaveBeenCalled();
    expect(
      screen.getByRole("heading", { name: "Paste into terminal" }),
    ).toBeTruthy();
  });

  it("does not paste after the terminal is replaced while the drawer is open", async () => {
    const paste = vi.spyOn(Terminal.prototype, "paste");
    const readText = vi
      .fn()
      .mockRejectedValue(
        new DOMException("The request is not allowed", "NotAllowedError"),
      );
    vi.stubGlobal("navigator", { clipboard: { readText } });
    stubTouchDevice();
    const { terminal, view } = await mountTerminal();
    const frames = installFrameQueue();
    const open = vi.spyOn(Terminal.prototype, "open");
    const opensBefore = open.mock.calls.length;
    await invokePaste("keyboard bar", terminal, view);
    await act(async () => {
      await Promise.resolve();
    });
    const field = await pasteField(frames);
    fireEvent.change(field, { target: { value: PASTE_TEXT } });

    view.rerender(
      <TerminalHost
        autoFocus={false}
        isPanelOpen
        session={makeTerminalSession({ id: "term_replaced" })}
      />,
    );
    await waitFor(() =>
      expect(open.mock.calls.length).toBeGreaterThan(opensBefore),
    );
    fireEvent.click(screen.getByRole("button", { name: "Paste to terminal" }));

    expect(paste).not.toHaveBeenCalled();
  });

  it("pastes a granted clipboard read without opening the drawer", async () => {
    const readText = vi.fn().mockResolvedValue("echo hello");
    vi.stubGlobal("navigator", { clipboard: { readText } });
    stubTouchDevice();
    const { terminal, view } = await mountTerminal();
    const paste = vi.spyOn(terminal, "paste");
    const error = vi.spyOn(toast, "error");

    await invokePaste("keyboard bar", terminal, view);

    await waitFor(() =>
      expect(paste).toHaveBeenCalledExactlyOnceWith("echo hello"),
    );
    expect(error).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("heading", { name: "Paste into terminal" }),
    ).toBeNull();
  });

  it("keeps a toast and no drawer when a fine pointer cannot read the clipboard", async () => {
    const readText = vi
      .fn()
      .mockRejectedValue(
        new DOMException("The request is not allowed", "NotAllowedError"),
      );
    vi.stubGlobal("navigator", { clipboard: { readText } });
    stubMatchMedia([]);
    const { terminal, view } = await mountTerminal();
    const error = vi.spyOn(toast, "error");

    await invokePaste("context menu", terminal, view);

    await waitFor(() =>
      expect(error).toHaveBeenCalledExactlyOnceWith(PASTE_DENIED),
    );
    expect(
      screen.queryByRole("heading", { name: "Paste into terminal" }),
    ).toBeNull();
  });

  it("ignores an older clipboard failure once a newer paste has started", async () => {
    const pending = installDeferredClipboard();
    stubTouchDevice();
    const { terminal, view } = await mountTerminal();
    const frames = installFrameQueue();
    const paste = vi.spyOn(terminal, "paste");
    const error = vi.spyOn(toast, "error");

    await invokePaste("keyboard bar", terminal, view);
    await invokePaste("keyboard bar", terminal, view);
    const older = pending[0];
    const newer = pending[1];
    if (older === undefined || newer === undefined) {
      throw new Error("Expected two pending clipboard reads");
    }

    await settleClipboard(() => {
      older.reject(clipboardDenied());
    });

    expect(
      screen.queryByRole("heading", { name: "Paste into terminal" }),
    ).toBeNull();
    expect(paste).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();

    await settleClipboard(() => {
      newer.reject(clipboardDenied());
    });

    expect(await pasteField(frames)).toBeTruthy();
    expect(paste).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("ignores an older clipboard success once a newer paste has started", async () => {
    const pending = installDeferredClipboard();
    stubTouchDevice();
    const { terminal, view } = await mountTerminal();
    const paste = vi.spyOn(terminal, "paste");

    await invokePaste("keyboard bar", terminal, view);
    await invokePaste("keyboard bar", terminal, view);
    const older = pending[0];
    const newer = pending[1];
    if (older === undefined || newer === undefined) {
      throw new Error("Expected two pending clipboard reads");
    }

    await settleClipboard(() => {
      older.resolve("echo stale\n");
    });
    expect(paste).not.toHaveBeenCalled();

    await settleClipboard(() => {
      newer.resolve("echo current\n");
    });
    expect(paste).toHaveBeenCalledExactlyOnceWith("echo current\n");
    expect(
      screen.queryByRole("heading", { name: "Paste into terminal" }),
    ).toBeNull();
  });

  it.each(["rejects", "resolves"] as const)(
    "drops a pending clipboard read that %s after cancel",
    async (outcome) => {
      const { error, paste, pending } = await openDrawerThenStartAnotherRead();
      const followUp = pending[1];
      if (followUp === undefined) {
        throw new Error("Expected a second clipboard read");
      }

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await settleClipboard(() => {
        if (outcome === "rejects") {
          followUp.reject(clipboardDenied());
          return;
        }
        followUp.resolve("echo injected\n");
      });

      expect(paste).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("heading", { name: "Paste into terminal" }),
      ).toBeNull();
    },
  );

  it.each(["rejects", "resolves"] as const)(
    "drops a pending clipboard read that %s after submit",
    async (outcome) => {
      const { error, paste, pending } = await openDrawerThenStartAnotherRead();
      const followUp = pending[1];
      if (followUp === undefined) {
        throw new Error("Expected a second clipboard read");
      }
      fireEvent.change(screen.getByRole("textbox", { name: "Text to paste" }), {
        target: { value: PASTE_TEXT },
      });

      fireEvent.click(
        screen.getByRole("button", { name: "Paste to terminal" }),
      );
      expect(paste).toHaveBeenCalledExactlyOnceWith(PASTE_TEXT);

      await settleClipboard(() => {
        if (outcome === "rejects") {
          followUp.reject(clipboardDenied());
          return;
        }
        followUp.resolve("echo injected\n");
      });

      expect(paste).toHaveBeenCalledExactlyOnceWith(PASTE_TEXT);
      expect(error).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("heading", { name: "Paste into terminal" }),
      ).toBeNull();
    },
  );
});
