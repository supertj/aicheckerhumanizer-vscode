# AI Checker Humanizer for VS Code

Select a paragraph in a Markdown, LaTeX or plain text file and check whether it reads as AI-written, or humanize it in place. The extension runs on the <a href="https://aicheckerhumanizer.com/ai-humanizer-api">AI humanizer API</a> from <a href="https://aicheckerhumanizer.com/">AI Checker Humanizer</a>, with your own API key.

## What it does

- **Check Selection for AI** sends the selected text. When there's enough text for a verdict, it shows an AI score from 0 to 100 and a label: Likely AI-written, Mixed or Likely human-written; otherwise it tells you why there's no verdict. In English and Portuguese, sentences that look AI-written are highlighted in the editor (red for likely AI, amber for suspicious) and marked in the overview ruler. Spanish and French get a verdict for the text as a whole.
- **Humanize Selection** rewrites the selected text and replaces the selection with the result in one edit, so Undo brings the original back. You can keep editing elsewhere in the file while it runs. If by then the passage no longer matches what you sent, you've closed the file, or VS Code can't apply the edit, the rewrite goes to your clipboard and the file is left alone.
- **Show API Credit Balance** shows how many credits you have left.
- **Clear AI Highlights** removes the sentence highlights.
- **Set API Key** stores your key.

Run them from the Command Palette under "AI Checker Humanizer". Check and Humanize are also in the editor's right-click menu when text is selected in Markdown, LaTeX and plain text files. No keyboard shortcuts are added.

In LaTeX, select just the prose. Commands inside the selection are sent too and may be rewritten. The rewriter keeps citations, URLs and numbers it recognizes, but read the result before you compile.

A verdict needs at least 150 words of English, or 200 words of Spanish, Portuguese or French. One check takes up to 10,000 words and one rewrite up to 3,000.

Our detector checks the full rewrite when all three of these hold: the selection has at least 150 English words, at least 80% of its words are English, and every paragraph to be rewritten is in English. If the detector doesn't rate the rewrite as likely human, your text stays as it was and no credits are used.

## Get an API key

1. Sign in at <a href="https://aicheckerhumanizer.com/">aicheckerhumanizer.com</a> with Google or a code sent to your email.
2. On your [account page](https://aicheckerhumanizer.com/account#api), create an API key. It starts with `ach_live_` and is shown only once.
3. In VS Code, run **AI Checker Humanizer: Set API Key** and paste it. The extension checks the key and shows your balance.

Your first key comes with 5,000 trial credits for 30 days if your email is verified and isn't a disposable address. That's enough for about 1,000 words of rewriting, or 5,000 words of checks.

## Pricing

API credits are prepaid and separate from the website's plans. They last 12 months.

| Pack | Price | Credits |
|---|---|---|
| Starter | $10 | 250,000 |
| Growth | $50 | 1,500,000 (+20%) |
| Scale | $200 | 6,500,000 (+30%) |

A check costs 1 credit per scored word, and only when it returns a verdict. A rewrite costs 5 credits per original word of each chunk that was rewritten; chunks shorter than 10 words count as 10. Chunks that fail or come back unchanged cost nothing. With the Starter pack that works out to $0.04 per 1,000 words checked and $0.20 per 1,000 words rewritten. Current prices are on the [pricing page](https://aicheckerhumanizer.com/pricing#api).

## Settings

- `aicheckerhumanizer.mode`: `standard` (default), `academic`, `casual` or `concise`.
- `aicheckerhumanizer.strength`: `light`, `medium` (default) or `heavy`. Sets how much the wording changes. When our detector checks a full English rewrite, only Rewrite mode applies.

The API key isn't a setting: it's kept in VS Code's secret storage, so it doesn't end up in `settings.json` or Settings Sync. Run **Set API Key** with an empty value to remove it.

## Privacy

- The extension connects to `https://aicheckerhumanizer.com/api/v1` only when you run a check, a rewrite, Set API Key or a balance check. A check sends only the selected text; a rewrite sends the selected text with your mode and strength. Every request carries your API key. Nothing else from the file or the workspace is sent.
- No telemetry, no analytics.
- On our side, text sent for a check isn't saved in our database. We cache passage fingerprints and scores, without the text, for 24 hours. Each request from the extension carries a request ID, so the scores and sentence positions it gets back (also without the text) are kept for 24 hours too, and a retry of that same request returns the same result. A rewrite can be fetched for about 70 minutes; its encrypted text is then deleted at the next cleanup, once the task has been finished for at least 10 minutes. For 90 days we keep a record of each request (time, key ID, word count, credits charged and our processing cost) without any text. The text is processed by the model providers behind our engine, which don't train on it.
- Full details, including which providers process the text, are in our [privacy policy](https://aicheckerhumanizer.com/privacy).

## Also on Open VSX

The same extension is published on Open VSX for VSCodium, Cursor and other editors that use it.

## Build

```sh
npm ci
npm run typecheck
npm test
npm run package
```

The API is documented at [aicheckerhumanizer.com/docs/api](https://aicheckerhumanizer.com/docs/api). Questions and bug reports: [GitHub issues](https://github.com/supertj/aicheckerhumanizer-vscode/issues) or support@aicheckerhumanizer.com.

## License

MIT
