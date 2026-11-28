import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "vscode";
import { activate } from "../src/extension";

const mocks = vi.hoisted(() => {
  const document = {
    uri: "test-document",
    isClosed: false,
    getText: vi.fn<(range?: { start: number; end: number }) => string>(() => "Original text."),
    offsetAt: (offset: number) => offset,
    positionAt: (offset: number) => offset,
  };
  const editor = { document, selection: { start: 0, end: "Original text.".length } };
  type ChangeEvent = { document: typeof document; contentChanges: { rangeOffset: number; rangeLength: number; text: string }[] };
  return {
    document,
    editor,
    commands: new Map<string, () => Promise<void>>(),
    window: {
      activeTextEditor: editor as typeof editor | undefined,
      createTextEditorDecorationType: vi.fn(),
      onDidChangeVisibleTextEditors: vi.fn(),
      showInputBox: vi.fn<() => Promise<string | undefined>>(),
      showInformationMessage: vi.fn<(message: string, ...items: string[]) => Promise<string | undefined>>(),
      showWarningMessage: vi.fn(),
      showErrorMessage: vi.fn(),
      withProgress: vi.fn((_: { title: string; cancellable?: boolean }, task: () => Promise<unknown>) => task()),
    },
    workspace: {
      applyEdit: vi.fn(async () => true),
      getConfiguration: () => ({ get: (_name: string, fallback: string) => fallback }),
      onDidChangeTextDocument: vi.fn<(listener: (event: ChangeEvent) => void) => void>(),
      onDidCloseTextDocument: vi.fn(),
    },
    replace: vi.fn(),
    clipboard: { writeText: vi.fn() },
    openExternal: vi.fn(),
  };
});

vi.mock("vscode", () => ({
  window: mocks.window,
  workspace: mocks.workspace,
  env: { clipboard: mocks.clipboard, openExternal: mocks.openExternal },
  commands: { registerCommand: (name: string, command: () => Promise<void>) => mocks.commands.set(name, command) },
  Uri: { parse: (value: string) => value },
  OverviewRulerLane: { Right: 4 },
  ProgressLocation: { Notification: 15 },
  Range: class {
    constructor(readonly start: number, readonly end: number) {}
  },
  WorkspaceEdit: class {
    replace = mocks.replace;
  },
}));

const SAVED_KEY = "ach_live_existing";
const NEW_KEY = "ach_live_replacement";
const BALANCE_URL = "https://aicheckerhumanizer.com/api/v1/balance";
const transport = vi.fn<typeof fetch>();
const secrets = {
  get: vi.fn(async () => SAVED_KEY),
  store: vi.fn(async () => {}),
  delete: vi.fn(async () => {}),
};

function runCommand(name: string): Promise<void> {
  const command = mocks.commands.get(`aicheckerhumanizer.${name}`);
  if (!command) throw new Error(`Command not registered: ${name}`);
  return command();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", transport);
  mocks.commands.clear();
  mocks.document.isClosed = false;
  mocks.editor.selection = { start: 0, end: "Original text.".length };
  mocks.window.activeTextEditor = mocks.editor;
  activate({ subscriptions: [], secrets } as unknown as ExtensionContext);
});

afterEach(() => vi.unstubAllGlobals());

describe("Set API key", () => {
  it("checks the submitted key before saving it, then shows the balance", async () => {
    let finishCheck!: (response: Response) => void;
    transport.mockReturnValue(new Promise((resolve) => { finishCheck = resolve; }));
    mocks.window.showInputBox.mockResolvedValue(`  ${NEW_KEY}  `);

    const command = runCommand("setApiKey");
    await vi.waitFor(() => expect(transport).toHaveBeenCalledWith(BALANCE_URL, expect.objectContaining({
      method: "GET",
      headers: { Authorization: `Bearer ${NEW_KEY}` },
    })));
    expect(secrets.store).not.toHaveBeenCalled();
    finishCheck(Response.json({ creditsRemaining: 1_002 }));

    await command;
    expect(secrets.store).toHaveBeenCalledWith("apiKey", NEW_KEY);
    expect(mocks.window.showInformationMessage).toHaveBeenCalledWith("You have 1,002 API credits.");
  });

  it.each([false, true])("keeps the existing key after a 401 (body read fails: %s)", async (bodyReadFails) => {
    mocks.window.showInputBox.mockResolvedValue(NEW_KEY);
    const response = Response.json({}, { status: 401 });
    if (bodyReadFails) vi.spyOn(response, "text").mockRejectedValue(new Error("Connection closed"));
    transport.mockResolvedValue(response);

    await runCommand("setApiKey");
    expect(secrets.store).not.toHaveBeenCalled();
    expect(secrets.delete).not.toHaveBeenCalled();
    expect(mocks.window.showErrorMessage).toHaveBeenCalledWith(
      "Your API key didn't work. It may be mistyped or revoked. Enter it again, or create a new key at https://aicheckerhumanizer.com/account#api",
      "Set API key", "Get a key",
    );
  });

  it.each(["network failure", "HTTP error"])("saves the key and shows a warning after a %s", async (failure) => {
    mocks.window.showInputBox.mockResolvedValue(NEW_KEY);
    if (failure === "network failure") transport.mockRejectedValue(new Error("Connection closed"));
    else transport.mockResolvedValue(Response.json({}, { status: 500 }));

    await runCommand("setApiKey");
    expect(secrets.store).toHaveBeenCalledWith("apiKey", NEW_KEY);
    expect(mocks.window.showWarningMessage).toHaveBeenCalledWith(
      "API key saved, but we couldn't check it right now. Run Show API credit balance later to test it.",
    );
  });

  it("clears the stored key when the input is blank", async () => {
    mocks.window.showInputBox.mockResolvedValue("  ");
    await runCommand("setApiKey");
    expect(secrets.delete).toHaveBeenCalledWith("apiKey");
    expect(transport).not.toHaveBeenCalled();
    expect(mocks.window.showInformationMessage).toHaveBeenCalledWith("API key removed.");
  });

  it("keeps the key cleared if an earlier balance check finishes after blank input", async () => {
    let finishCheck!: (response: Response) => void;
    transport.mockReturnValue(new Promise((resolve) => { finishCheck = resolve; }));
    mocks.window.showInputBox.mockResolvedValueOnce(NEW_KEY).mockResolvedValueOnce("");

    const first = runCommand("setApiKey");
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    await runCommand("setApiKey");
    finishCheck(Response.json({ creditsRemaining: 10 }));
    await first;

    expect(secrets.delete).toHaveBeenCalledExactlyOnceWith("apiKey");
    expect(secrets.store).not.toHaveBeenCalled();
  });
});

describe("Balance notifications", () => {
  it.each(["balance", "setApiKey"])("offers Buy credits at zero balance from %s", async (command) => {
    mocks.window.showInputBox.mockResolvedValue(NEW_KEY);
    mocks.window.showInformationMessage.mockResolvedValue("Buy credits");
    transport.mockResolvedValue(Response.json({ creditsRemaining: 0 }));

    await runCommand(command);

    expect(mocks.window.showInformationMessage).toHaveBeenCalledExactlyOnceWith("You have 0 API credits.", "Buy credits");
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith("https://aicheckerhumanizer.com/pricing#api");
  });
});

describe("Editor prompts", () => {
  it.each(["check", "humanize"])("asks the user to open a file for %s when no editor is focused", async (command) => {
    mocks.window.activeTextEditor = undefined;

    await runCommand(command);

    expect(mocks.window.showInformationMessage).toHaveBeenCalledExactlyOnceWith(`Open a file and select the text you want to ${command}.`);
    expect(transport).not.toHaveBeenCalled();
  });

  it("reports when there are no AI highlights to clear", async () => {
    await runCommand("clearHighlights");

    expect(mocks.window.showInformationMessage).toHaveBeenCalledExactlyOnceWith("There are no AI highlights to clear.");
  });
});

describe("Humanize selection", () => {
  const completed = { taskId: "test-task", status: "completed", output: "A rewrite.", creditsCharged: 5 };

  it("replaces the original selection after text is inserted above it during the rewrite", async () => {
    const original = "Original text.";
    const heading = "Heading\n";
    const inserted = "New line 🙂\n";
    let contents = heading + original;
    const selection = { start: heading.length, end: contents.length };
    mocks.editor.selection = selection;
    mocks.document.getText.mockImplementation((range) => range ? contents.slice(range.start, range.end) : contents);
    let finishRewrite!: (response: Response) => void;
    transport.mockReturnValue(new Promise((resolve) => { finishRewrite = resolve; }));

    const command = runCommand("humanize");
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    contents = inserted + contents;
    const [onChange] = mocks.workspace.onDidChangeTextDocument.mock.lastCall!;
    onChange({ document: mocks.document, contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: inserted }] });
    finishRewrite(Response.json(completed, { status: 202 }));
    await command;

    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(mocks.document.uri, {
      start: selection.start + inserted.length,
      end: selection.end + inserted.length,
    }, completed.output);
    expect(mocks.workspace.applyEdit).toHaveBeenCalledTimes(1);
    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
  });

  it.each(["changed", "closed", "read-only", "edit rejected"])("uses the same clipboard message when the document is %s", async (state) => {
    transport.mockImplementation(async () => {
      if (state === "changed") mocks.document.getText.mockReturnValue("Edited text.");
      if (state === "closed") mocks.document.isClosed = true;
      return Response.json(completed, { status: 202 });
    });
    if (state === "read-only") mocks.workspace.applyEdit.mockResolvedValue(false);
    if (state === "edit rejected") mocks.workspace.applyEdit.mockRejectedValue(new Error("Could not edit"));

    await runCommand("humanize");
    expect(mocks.workspace.applyEdit).toHaveBeenCalledTimes(state === "read-only" || state === "edit rejected" ? 1 : 0);
    expect(mocks.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(completed.output);
    expect(mocks.window.showInformationMessage).toHaveBeenCalledWith(
      "We couldn't replace the selection, so the rewrite is on your clipboard. Humanized. 5 credits used.",
    );
  });

  it("leaves the document and clipboard alone for whitespace-only output", async () => {
    transport.mockResolvedValue(Response.json({ ...completed, output: " \n\t", creditsCharged: 0 }, { status: 202 }));

    await runCommand("humanize");
    expect(mocks.workspace.applyEdit).not.toHaveBeenCalled();
    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
    expect(mocks.window.showInformationMessage).toHaveBeenCalledWith(
      "The rewrite came back empty, so your text wasn't changed. No credits were used. Try again.",
    );
    const [progress] = mocks.window.withProgress.mock.lastCall!;
    expect(progress.title).toBe("Humanizing… this can take a few minutes.");
    expect(progress.cancellable).not.toBe(true);
  });
});
