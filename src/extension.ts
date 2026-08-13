import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import * as Diff from 'diff';
import { ReportViewProvider } from './reportViewProvider';
import { FileStats } from './types';
import { computeAiScore, generateMarkdownReport } from './analysis';

const fileStats = new Map<string, FileStats>();
const sessionEvents: Array<{ time: number; timeIso: string; type: string }> = [];

let trackingEnabled = true;
let statusBarItem: vscode.StatusBarItem;
let accumulatedActiveMs = 0;
let activeSinceMs: number | null = Date.now();
let timerInterval: NodeJS.Timeout | undefined;

const PAUSE_THRESHOLD_MS = 10_000;

function makeEvent(type: string, size: number, extra?: object) {
    const now = Date.now();
    return { time: now, timeIso: new Date(now).toISOString(), type, size, ...extra };
}

function getStats(uri: vscode.Uri): FileStats {
    const key = uri.toString();
    if (!fileStats.has(key)) {
        fileStats.set(key, {
            edits: 0,
            pastes: 0,
            pauses: 0,
            lastEditTime: null,
            lastEditLine: null,
            lastKnownHash: null,
            lastKnownLength: 0,
            burstStart: null,
            burstAdded: 0,
            burstDeleted: 0,
            recordingDelta: 0,
            snapshotHistory: [],
            events: [],
        });
    }
    return fileStats.get(key)!;
}

function hashContent(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// ---- Snapshots (content-addressed, git style) ----

async function writeSnapshot(text: string): Promise<string | null> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { return null; }

    const hash = hashContent(text);
    const snapDir = vscode.Uri.joinPath(folder.uri, '.codetrail', 'snapshots');
    const snapFile = vscode.Uri.joinPath(snapDir, `${hash}.txt`);

    await vscode.workspace.fs.createDirectory(snapDir);
    try {
        await vscode.workspace.fs.stat(snapFile); // already exists — dedup
    } catch {
        await vscode.workspace.fs.writeFile(snapFile, Buffer.from(text, 'utf8'));
    }
    return hash;
}

async function readSnapshot(hash: string): Promise<string | null> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { return null; }
    try {
        const raw = await vscode.workspace.fs.readFile(
            vscode.Uri.joinPath(folder.uri, '.codetrail', 'snapshots', `${hash}.txt`)
        );
        return Buffer.from(raw).toString('utf8');
    } catch {
        return null;
    }
}

function diffSummary(oldText: string, newText: string) {
    const changes = Diff.diffLines(oldText, newText);
    let linesAdded = 0;
    let linesRemoved = 0;
    const addedPreviews: string[] = [];
    for (const part of changes) {
        const lineCount = part.count ?? 0;
        if (part.added) {
            linesAdded += lineCount;
            if (addedPreviews.length < 3) {
                addedPreviews.push(part.value.split('\n')[0].slice(0, 80));
            }
        } else if (part.removed) {
            linesRemoved += lineCount;
        }
    }
    return { linesAdded, linesRemoved, addedPreviews };
}

// ---- Typing bursts ----

function flushBurst(stats: FileStats) {
    if (stats.burstStart === null) { return; }
    if (stats.burstAdded > 0 || stats.burstDeleted > 0) {
        stats.events.push(
            makeEvent('typing-burst', stats.burstAdded, {
                deleted: stats.burstDeleted,
                duration: (stats.lastEditTime ?? Date.now()) - stats.burstStart,
            })
        );
    }
    stats.burstStart = null;
    stats.burstAdded = 0;
    stats.burstDeleted = 0;
}

// ---- Untracked change detection ----

async function checkForUntrackedChanges(document: vscode.TextDocument) {
    const stats = fileStats.get(document.uri.toString());
    if (!stats || stats.lastKnownHash === null) { return; }

    const text = document.getText();
    const currentHash = hashContent(text);
    if (currentHash === stats.lastKnownHash) { return; }

    const event: any = makeEvent('untracked-change', text.length - stats.lastKnownLength);

    const oldText = await readSnapshot(stats.lastKnownHash);
    if (oldText !== null) {
        const summary = diffSummary(oldText, text);
        event.linesAdded = summary.linesAdded;
        event.linesRemoved = summary.linesRemoved;
        event.preview = summary.addedPreviews;
    }
    stats.events.push(event);

    const newHash = await writeSnapshot(text);
    stats.lastKnownHash = newHash ?? currentHash;
    stats.lastKnownLength = text.length;
    stats.snapshotHistory.push({ time: Date.now(), hash: stats.lastKnownHash });
}

// ---- Persistence ----

async function saveReport(uri: vscode.Uri, document?: vscode.TextDocument) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { return; }

    const stats = fileStats.get(uri.toString());
    if (!stats) { return; }

    if (document) {
        const text = document.getText();
        const newHash = hashContent(text);
        const changed = newHash !== stats.lastKnownHash;
        stats.lastKnownHash = (await writeSnapshot(text)) ?? newHash;
        stats.lastKnownLength = text.length;
        if (changed) {
            stats.events.push(makeEvent('snapshot', text.length));
            stats.snapshotHistory.push({ time: Date.now(), hash: stats.lastKnownHash });
        }
    }

    const relative = path.relative(folder.uri.fsPath, uri.fsPath);
    if (relative.startsWith('..')) { return; }
    const reportName = relative.split(path.sep).join('__') + '.json';

    const reportDir = vscode.Uri.joinPath(folder.uri, '.codetrail');
    const reportFile = vscode.Uri.joinPath(reportDir, reportName);

    const report = {
        file: relative,
        generated: new Date().toISOString(),
        edits: stats.edits,
        pastes: stats.pastes,
        pauses: stats.pauses,
        lastKnownHash: stats.lastKnownHash,
        lastKnownLength: stats.lastKnownLength,
        snapshotHistory: stats.snapshotHistory,
        events: stats.events,
    };

    await vscode.workspace.fs.createDirectory(reportDir);
    await vscode.workspace.fs.writeFile(
        reportFile,
        Buffer.from(JSON.stringify(report, null, 2), 'utf8')
    );
}

async function saveSessionLog() {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { return; }

    const reportDir = vscode.Uri.joinPath(folder.uri, '.codetrail');
    const sessionFile = vscode.Uri.joinPath(reportDir, '_session.json');

    let existing: Array<{ time: number; timeIso: string; type: string }> = [];
    try {
        const raw = await vscode.workspace.fs.readFile(sessionFile);
        existing = JSON.parse(Buffer.from(raw).toString('utf8')).events ?? [];
    } catch { /* first session */ }

    await vscode.workspace.fs.createDirectory(reportDir);
    await vscode.workspace.fs.writeFile(
        sessionFile,
        Buffer.from(
            JSON.stringify({ events: [...existing, ...sessionEvents.splice(0)] }, null, 2),
            'utf8'
        )
    );
}

async function loadReports() {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { return; }

    const reportDir = vscode.Uri.joinPath(folder.uri, '.codetrail');
    try {
        const files = await vscode.workspace.fs.readDirectory(reportDir);
        for (const [name, type] of files) {
            if (type !== vscode.FileType.File) { continue; }
            if (!name.endsWith('.json') || name.startsWith('_')) { continue; }
            const raw = await vscode.workspace.fs.readFile(
                vscode.Uri.joinPath(reportDir, name)
            );
            const report = JSON.parse(Buffer.from(raw).toString('utf8'));
            const fileUri = vscode.Uri.joinPath(folder.uri, report.file);
            fileStats.set(fileUri.toString(), {
                edits: report.edits ?? 0,
                pastes: report.pastes ?? 0,
                pauses: report.pauses ?? 0,
                lastEditTime: null,
                lastEditLine: null,
                lastKnownHash: report.lastKnownHash ?? null,
                lastKnownLength: report.lastKnownLength ?? 0,
                burstStart: null,
                burstAdded: 0,
                burstDeleted: 0,
                recordingDelta: 0,
                snapshotHistory: report.snapshotHistory ?? [],
                events: report.events ?? [],
            });
        }
    } catch { /* no .codetrail folder yet */ }
}

// ---- Recording start/stop bookkeeping ----

function recordingStopped() {
    const now = Date.now();
    for (const stats of fileStats.values()) {
        flushBurst(stats);
        if (stats.recordingDelta !== 0) {
            stats.events.push(makeEvent('recording-summary', stats.recordingDelta));
            stats.recordingDelta = 0;
        }
        stats.events.push(makeEvent('recording-stopped', 0));
    }
    sessionEvents.push({ time: now, timeIso: new Date(now).toISOString(), type: 'tracking-paused' });
    saveSessionLog();
}

async function recordingStarted(isResume: boolean) {
    const now = Date.now();
    for (const stats of fileStats.values()) {
        stats.lastEditTime = null;
        stats.recordingDelta = 0;
        stats.events.push(makeEvent(isResume ? 'recording-resumed' : 'recording-started', 0));
    }
    for (const document of vscode.workspace.textDocuments) {
        if (document.uri.scheme === 'file') {
            await checkForUntrackedChanges(document);
        }
    }
    sessionEvents.push({
        time: now,
        timeIso: new Date(now).toISOString(),
        type: isResume ? 'tracking-resumed' : 'tracking-started',
    });
    saveSessionLog();
}

// ---- Status bar & timer ----

function currentSessionMs(): number {
    const running = activeSinceMs !== null ? Date.now() - activeSinceMs : 0;
    return accumulatedActiveMs + running;
}

function formatElapsed(ms: number): string {
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n: number) => n.toString().padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function updateStatusBar() {
    const elapsed = formatElapsed(currentSessionMs());
    if (trackingEnabled) {
        statusBarItem.text = `$(circle-filled) CodeTrail ${elapsed}`;
        statusBarItem.tooltip = 'CodeTrail is recording — click to pause';
    } else {
        statusBarItem.text = `$(circle-slash) CodeTrail ${elapsed} (paused)`;
        statusBarItem.tooltip = 'CodeTrail is paused — click to resume';
    }
}

// ---- Timelapse panel ----

function showTimelapsePanel(frames: Array<{ time: number; text: string }>, title: string) {
    const panel = vscode.window.createWebviewPanel(
        'codetrailTimelapse',
        `Timelapse: ${title}`,
        vscode.ViewColumn.Beside,
        { enableScripts: true }
    );
    panel.webview.html = `<!DOCTYPE html>
<html><body style="font-family:var(--vscode-font-family); color:var(--vscode-foreground); padding:10px;">
<div style="display:flex; gap:8px; align-items:center; margin-bottom:8px;">
  <button id="play">\u25B6 Play</button>
  <input id="scrub" type="range" min="0" max="${frames.length - 1}" value="0" style="flex:1;">
  <span id="stamp" style="font-size:12px; white-space:nowrap;"></span>
</div>
<pre id="code" style="font-family:var(--vscode-editor-font-family); font-size:12px; background:var(--vscode-editor-background); padding:10px; overflow:auto; max-height:80vh;"></pre>
<script>
const frames = ${JSON.stringify(frames)};
let i = 0, playing = false, timer = null;
const code = document.getElementById('code');
const scrub = document.getElementById('scrub');
const stamp = document.getElementById('stamp');
const playBtn = document.getElementById('play');
function show(n) {
  i = n;
  code.textContent = frames[n].text;
  scrub.value = n;
  stamp.textContent = (n + 1) + '/' + frames.length + ' \u2014 ' + new Date(frames[n].time).toLocaleTimeString();
}
playBtn.onclick = () => {
  playing = !playing;
  playBtn.textContent = playing ? '\u23F8 Pause' : '\u25B6 Play';
  if (playing) {
    timer = setInterval(() => {
      if (i < frames.length - 1) { show(i + 1); }
      else { playing = false; clearInterval(timer); playBtn.textContent = '\u25B6 Play'; }
    }, 700);
  } else { clearInterval(timer); }
};
scrub.oninput = () => show(Number(scrub.value));
show(0);
</script></body></html>`;
}

// ---- Activation ----

export function activate(context: vscode.ExtensionContext) {
    console.log('CodeTrail is now active');

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.command = 'codetrail.toggleTracking';
    context.subscriptions.push(statusBarItem);
    updateStatusBar();
    statusBarItem.show();

    timerInterval = setInterval(updateStatusBar, 1000);
    context.subscriptions.push({ dispose: () => clearInterval(timerInterval) });

    const provider = new ReportViewProvider();
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(ReportViewProvider.viewType, provider)
    );

    function refreshPanel(uri: vscode.Uri) {
        const stats = getStats(uri);
        const ai = computeAiScore(stats);
        provider.updateStats(stats, ai);
    }

    // ---- Periodic persistence (works without manual saving) ----
    const persistInterval = setInterval(async () => {
        if (!trackingEnabled) { return; }
        for (const document of vscode.workspace.textDocuments) {
            if (document.uri.scheme === 'file' && document.isDirty) {
                const stats = fileStats.get(document.uri.toString());
                if (stats) {
                    flushBurst(stats);
                    await saveReport(document.uri, document);
                }
            }
        }
    }, 30_000);
    context.subscriptions.push({ dispose: () => clearInterval(persistInterval) });

    // ---- Toggle command ----
    context.subscriptions.push(
        vscode.commands.registerCommand('codetrail.toggleTracking', async () => {
            trackingEnabled = !trackingEnabled;

            if (trackingEnabled) {
                activeSinceMs = Date.now();
                await recordingStarted(true);
            } else {
                accumulatedActiveMs = currentSessionMs();
                activeSinceMs = null;
                recordingStopped();
            }
            updateStatusBar();
            const editor = vscode.window.activeTextEditor;
            if (editor) { refreshPanel(editor.document.uri); }
            vscode.window.showInformationMessage(
                trackingEnabled ? 'CodeTrail: tracking resumed' : 'CodeTrail: tracking paused'
            );
        })
    );

    // ---- Generate Writing Report command ----
    context.subscriptions.push(
        vscode.commands.registerCommand('codetrail.generateReport', async () => {
            const editor = vscode.window.activeTextEditor;
            const folder = vscode.workspace.workspaceFolders?.[0];
            if (!editor || !folder) {
                vscode.window.showInformationMessage('CodeTrail: open a file in a workspace first');
                return;
            }
            const stats = getStats(editor.document.uri);
            flushBurst(stats);
            const ai = computeAiScore(stats);
            const relative = path.relative(folder.uri.fsPath, editor.document.uri.fsPath);
            const md = generateMarkdownReport(relative, stats, ai);
            const reportUri = vscode.Uri.joinPath(
                folder.uri,
                '.codetrail',
                relative.split(path.sep).join('__') + '.report.md'
            );
            await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder.uri, '.codetrail'));
            await vscode.workspace.fs.writeFile(reportUri, Buffer.from(md, 'utf8'));
            await vscode.commands.executeCommand('markdown.showPreview', reportUri);
        })
    );

    // ---- Timelapse command ----
    context.subscriptions.push(
        vscode.commands.registerCommand('codetrail.showTimelapse', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) { return; }
            const stats = getStats(editor.document.uri);
            if (stats.snapshotHistory.length < 2) {
                vscode.window.showInformationMessage(
                    'CodeTrail: need at least 2 snapshots for a timelapse \u2014 keep writing!'
                );
                return;
            }
            const frames: Array<{ time: number; text: string }> = [];
            for (const snap of stats.snapshotHistory) {
                const text = await readSnapshot(snap.hash);
                if (text !== null) { frames.push({ time: snap.time, text }); }
            }
            if (frames.length < 2) {
                vscode.window.showInformationMessage('CodeTrail: snapshot files missing \u2014 keep writing to create new ones');
                return;
            }
            showTimelapsePanel(frames, path.basename(editor.document.fileName));
        })
    );

    // ---- Load past reports, mark session start ----
    loadReports().then(async () => {
        const now = Date.now();
        sessionEvents.push({ time: now, timeIso: new Date(now).toISOString(), type: 'tracking-started' });
        saveSessionLog();

        for (const document of vscode.workspace.textDocuments) {
            if (document.uri.scheme === 'file') {
                await checkForUntrackedChanges(document);
            }
        }

        const editor = vscode.window.activeTextEditor;
        if (editor && editor.document.uri.scheme === 'file') {
            refreshPanel(editor.document.uri);
        }
    });

    // ---- Panel follows the active file ----
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(async (editor) => {
            if (editor && editor.document.uri.scheme === 'file') {
                await checkForUntrackedChanges(editor.document);
                refreshPanel(editor.document.uri);
            }
        })
    );

    // ---- Track edits per file ----
    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument((event) => {
            if (!trackingEnabled) { return; }
            if (event.document.uri.scheme !== 'file') { return; }

            const stats = getStats(event.document.uri);
            const now = Date.now();

            if (stats.lastEditTime !== null && now - stats.lastEditTime > PAUSE_THRESHOLD_MS) {
                flushBurst(stats);
                stats.pauses++;
                stats.events.push(makeEvent('pause', now - stats.lastEditTime));
            }
            stats.lastEditTime = now;

            for (const change of event.contentChanges) {
                // edit counter: counts distinct locations, not keystrokes
                const editLine = change.range.start.line;
                if (stats.lastEditLine === null || editLine !== stats.lastEditLine) {
                    stats.edits++;
                }
                stats.lastEditLine = editLine;

                if (change.text.length > 10) {
                    flushBurst(stats);
                    stats.pastes++;
                    stats.events.push(makeEvent('bulk-insert', change.text.length, {
                        preview: [change.text.split('\n')[0].slice(0, 80)],
                        lines: change.text.split('\n').length,
                    }));
                    stats.recordingDelta += change.text.length - change.rangeLength;
                } else {
                    if (stats.burstStart === null) { stats.burstStart = now; }
                    stats.burstAdded += change.text.length;
                    stats.burstDeleted += change.rangeLength;
                    stats.recordingDelta += change.text.length - change.rangeLength;
                }
            }

            if (vscode.window.activeTextEditor?.document.uri.toString() === event.document.uri.toString()) {
                refreshPanel(event.document.uri);
            }
        })
    );

    // ---- Write reports on save ----
    context.subscriptions.push(
        vscode.workspace.onDidSaveTextDocument((document) => {
            if (!trackingEnabled) { return; }
            if (document.uri.scheme === 'file') {
                const stats = fileStats.get(document.uri.toString());
                if (stats) { flushBurst(stats); }
                saveReport(document.uri, document);
            }
        })
    );
}

export function deactivate() {}