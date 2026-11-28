import * as vscode from "vscode";
import {
  ApiClient, ApiError, CREDITS_URL, KEY_URL, formatBalance, formatDetection, formatHumanize, rewriteOutput,
  type Balance, type Mode, type Strength,
} from "./api";
import { mapRewriteRange, replacementRange, shiftHighlights, type Highlight, type OffsetChange, type OffsetRange } from "./ranges";

const EXTENSION = "aicheckerhumanizer";
const KEY = "apiKey";

function editorRange(document: vscode.TextDocument, { start, end }: OffsetRange): vscode.Range {
  return new vscode.Range(document.positionAt(start), document.positionAt(end));
}

export function activate(context: vscode.ExtensionContext): void {
  const ai = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(244, 63, 94, 0.29)",
    overviewRulerColor: "rgba(244, 63, 94, 0.85)",
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    light: { backgroundColor: "rgba(225, 29, 72, 0.19)", overviewRulerColor: "rgba(225, 29, 72, 0.85)" },
  });
  const suspicious = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(245, 158, 11, 0.27)",
    overviewRulerColor: "rgba(245, 158, 11, 0.85)",
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    light: { backgroundColor: "rgba(217, 119, 6, 0.20)", overviewRulerColor: "rgba(217, 119, 6, 0.85)" },
  });
  const highlights = new Map<string, Highlight[]>();
  const busy = { check: false, humanize: false };
  let pendingCheck: { document: vscode.TextDocument; edits: OffsetChange[][] } | undefined;
  let pendingRewrite: { document: vscode.TextDocument; range: OffsetRange } | undefined;
  let keySubmission = 0;

  function draw(editor: vscode.TextEditor): void {
    const ranges = highlights.get(editor.document.uri.toString()) ?? [];
    const red: vscode.Range[] = [];
    const amber: vscode.Range[] = [];
    for (const range of ranges) {
      (range.color === "ai" ? red : amber).push(editorRange(editor.document, range));
    }
    editor.setDecorations(ai, red);
    editor.setDecorations(suspicious, amber);
  }

  function refresh(uri: string): void {
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.toString() === uri) draw(editor);
    }
  }

  function withProgress<T>(title: string, task: () => Promise<T>): Thenable<T> {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
  }

  async function showError(error: unknown): Promise<void> {
    if (!(error instanceof ApiError)) {
      void vscode.window.showErrorMessage("Something went wrong. Try again in a minute.");
      return;
    }
    const actions = {
      missingKey: ["Set API key", "Get a key"],
      buyCredits: ["Buy credits"],
    };
    const choice = await vscode.window.showErrorMessage(error.message, ...(error.action ? actions[error.action] : []));
    switch (choice) {
      case "Set API key":
        await vscode.commands.executeCommand(`${EXTENSION}.setApiKey`);
        break;
      case "Get a key":
        await vscode.env.openExternal(vscode.Uri.parse(KEY_URL));
        break;
      case "Buy credits":
        await vscode.env.openExternal(vscode.Uri.parse(CREDITS_URL));
        break;
    }
  }

  async function getKey(): Promise<string> {
    const key = await context.secrets.get(KEY);
    if (!key) throw new ApiError("Add your AI Checker Humanizer API key first.", "missingKey");
    return key;
  }

  function checkBalance(key: string): Thenable<Balance> {
    const client = new ApiClient(key, fetch);
    return withProgress("Checking API credit balance…", () => client.getBalance());
  }

  async function showBalanceMessage(message: string, offerCredits: boolean): Promise<void> {
    if (!offerCredits) {
      void vscode.window.showInformationMessage(message);
      return;
    }
    const choice = await vscode.window.showInformationMessage(message, "Buy credits");
    if (choice === "Buy credits") await vscode.env.openExternal(vscode.Uri.parse(CREDITS_URL));
  }

  async function showBalance(): Promise<void> {
    const balance = await checkBalance(await getKey());
    await showBalanceMessage(formatBalance(balance), balance.creditsRemaining === 0);
  }

  async function setKey(): Promise<void> {
    const input = await vscode.window.showInputBox({
      title: "API key",
      prompt: `Create a key on your account page: ${KEY_URL}`,
      placeHolder: "Enter a key, or leave blank to clear it.",
      password: true,
      ignoreFocusOut: true,
      validateInput(value) {
        if (value.trim() && !value.trim().startsWith("ach_live_")) {
          return "API keys start with ach_live_.";
        }
      },
    });
    if (input === undefined) return;
    const submission = ++keySubmission;
    const key = input.trim();
    if (!key) {
      await context.secrets.delete(KEY);
      void vscode.window.showInformationMessage("API key removed.");
      return;
    }
    let balanceMessage: string | undefined;
    let offerCredits = false;
    try {
      const balance = await checkBalance(key);
      balanceMessage = formatBalance(balance);
      offerCredits = balance.creditsRemaining === 0;
    } catch (error) {
      if (submission === keySubmission && error instanceof ApiError && error.status === 401) throw error;
    }
    if (submission !== keySubmission) return;
    await context.secrets.store(KEY, key);
    if (balanceMessage) {
      await showBalanceMessage(balanceMessage, offerCredits);
    } else {
      void vscode.window.showWarningMessage("API key saved, but we couldn't check it right now. Run Show API credit balance later to test it.");
    }
  }

  async function check(document: vscode.TextDocument, start: number, original: string): Promise<void> {
    const tracked = { document, edits: [] as OffsetChange[][] };
    pendingCheck = tracked;
    const uri = document.uri.toString();
    try {
      const client = new ApiClient(await getKey(), fetch);
      const result = await withProgress("Checking for AI…", () => client.detect(original));
      if (pendingCheck === tracked) {
        let ranges: Highlight[] = [];
        for (const { start: from, end: to, color } of result.sentences) {
          if ((color === "ai" || color === "suspicious") &&
            Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from < to && to <= original.length) {
            ranges.push({ start: start + from, end: start + to, color });
          }
        }
        for (const changes of tracked.edits) ranges = shiftHighlights(ranges, changes);
        if (ranges.length) highlights.set(uri, ranges);
        else highlights.delete(uri);
        refresh(uri);
      }
      const message = formatDetection(result);
      if (result.verdict?.basis === "per_language") {
        // Notification text collapses newlines, so use dialog detail for the language breakdown.
        const [score, ...details] = message.split("\n");
        void vscode.window.showInformationMessage(score, { modal: true, detail: details.join("\n") });
      } else {
        void vscode.window.showInformationMessage(message);
      }
    } finally {
      pendingCheck = undefined;
    }
  }

  async function insertRewrite(document: vscode.TextDocument, selection: OffsetRange, original: string, output: string): Promise<string> {
    if (!document.isClosed) {
      const range = replacementRange(selection, original, (offsets) => {
        const candidate = editorRange(document, offsets);
        if (document.offsetAt(candidate.start) === offsets.start && document.offsetAt(candidate.end) === offsets.end) {
          return document.getText(candidate);
        }
      });
      if (range) {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, editorRange(document, range), output);
        if (await vscode.workspace.applyEdit(edit).then((applied) => applied, () => false)) return "";
      }
    }
    await vscode.env.clipboard.writeText(output);
    return "We couldn't replace the selection, so the rewrite is on your clipboard.";
  }

  async function humanize(document: vscode.TextDocument, start: number, original: string): Promise<void> {
    const settings = vscode.workspace.getConfiguration(EXTENSION, document);
    const mode = settings.get<Mode>("mode", "standard");
    const strength = settings.get<Strength>("strength", "medium");
    const tracked = { document, range: { start, end: start + original.length } };
    pendingRewrite = tracked;
    try {
      const client = new ApiClient(await getKey(), fetch);
      const { task, skippedWords } = await withProgress("Humanizing… this can take a few minutes.", async () => {
        const initial = await client.startHumanize(original, mode, strength);
        const task = await client.pollHumanize(initial);
        return { task, skippedWords: initial.skippedWords ?? 0 };
      });
      const output = rewriteOutput(task);
      const clipboard = output === undefined ? "" : await insertRewrite(document, tracked.range, original, output);
      const summary = formatHumanize(task, skippedWords);
      void vscode.window.showInformationMessage(clipboard ? `${clipboard} ${summary}` : summary);
    } finally {
      pendingRewrite = undefined;
    }
  }

  async function useSelection(operation: keyof typeof busy): Promise<void> {
    if (busy[operation]) {
      void vscode.window.showInformationMessage(operation === "check" ? "A check is already running." : "A rewrite is already running.");
      return;
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage(operation === "check"
        ? "Open a file and select the text you want to check."
        : "Open a file and select the text you want to humanize.");
      return;
    }
    const original = editor.document.getText(editor.selection);
    if (!original.trim()) {
      void vscode.window.showInformationMessage(operation === "check"
        ? "Select the text you want to check first."
        : "Select the text you want to humanize first.");
      return;
    }

    busy[operation] = true;
    const { document, selection } = editor;
    const start = document.offsetAt(selection.start);
    try {
      if (operation === "check") {
        await check(document, start, original);
      } else {
        await humanize(document, start, original);
      }
    } finally {
      busy[operation] = false;
    }
  }

  function register(name: string, command: () => void | Promise<void>): vscode.Disposable {
    return vscode.commands.registerCommand(`${EXTENSION}.${name}`, async () => {
      try {
        await command();
      } catch (error) {
        await showError(error);
      }
    });
  }

  context.subscriptions.push(
    ai, suspicious,
    register("check", () => useSelection("check")),
    register("humanize", () => useSelection("humanize")),
    register("balance", showBalance),
    register("setApiKey", setKey),
    register("clearHighlights", () => {
      pendingCheck = undefined;
      if (highlights.size === 0) {
        void vscode.window.showInformationMessage("There are no AI highlights to clear.");
        return;
      }
      highlights.clear();
      vscode.window.visibleTextEditors.forEach(draw);
    }),
    vscode.window.onDidChangeVisibleTextEditors((editors) => editors.forEach(draw)),
    vscode.workspace.onDidCloseTextDocument((document) => {
      highlights.delete(document.uri.toString());
      if (pendingCheck?.document === document) pendingCheck = undefined;
    }),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (!contentChanges.length) return;
      const uri = document.uri.toString();
      const current = highlights.get(uri);
      const check = pendingCheck?.document === document ? pendingCheck : undefined;
      const rewrite = pendingRewrite?.document === document ? pendingRewrite : undefined;
      if (!current && !check && !rewrite) return;
      const changes = contentChanges.map(({ rangeOffset, rangeLength, text }) =>
        ({ rangeOffset, rangeLength, textLength: text.length }));
      if (check) check.edits.push(changes);
      if (rewrite) rewrite.range = mapRewriteRange(rewrite.range, changes);
      if (current) {
        const ranges = shiftHighlights(current, changes);
        if (ranges.length) highlights.set(uri, ranges);
        else highlights.delete(uri);
        refresh(uri);
      }
    }),
  );
}
