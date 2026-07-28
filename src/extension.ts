import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import { ReportViewProvider } from './reportViewProvider';

interface TrailEvent {
    time: number;
    timeIso: string;
    type: string;
    size: number;
    duration?: number; // ms, for typing bursts
    deleted?: number;  // chars removed, for typing bursts
}

interface FileStats {
    edits: number;
    pastes: number;
    pauses: number;
    lastEditTime: number | null;
    lastKnownHash: string | null;
    lastKnownLength: number;
    // current typing burst accumulator
    burstStart: number | null;
    burstAdded: number;
    burstDeleted: number;
    // net chars changed during the current recording stretch
    recordingDelta: number;
    events: TrailEvent[];
}

const fileStats = new Map<string, FileStats>();
const sessionEvents: Array<{ time: number; timeIso: string; type: string }> = [];

let trackingEnabled = true;
let statusBarItem: vscode.StatusBarItem;
let accumulatedActiveMs = 0;
let activeSinceMs: number | null = Date.now();
let timerInterval: NodeJS.Timeout | undefined;

const PAUSE_THRESHOLD_MS = 10_000;

function makeEvent(type: string, size: number, extra?: Partial<TrailEvent>): TrailEvent {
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
            lastKnownHash: null,
            lastKnownLength: 0,
            burstStart: null,
            burstAdded: 0,
            burstDeleted: 0,
            recordingDelta: 0,
            events: [],
        });
    }
    return fileStats.get(key)!;
}

function hashContent(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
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

function checkForUntrackedChanges(document: vscode.TextDocument) {
    const stats = fileStats.get(document.uri.toString());
    if (!stats || stats.lastKnownHash === null) { return; }

    const text = document.getText();
    const currentHash = hashContent(text);
    if (currentHash !== stats.lastKnownHash) {
        stats.events.push(makeEvent('untracked-change', text.length - stats.lastKnownLength));
        stats.lastKnownHash = currentHash;
        stats.lastKnownLength = text.length;
    }
}

// ---- Persistence ----

async function saveReport(uri: vscode.Uri, document?: vscode.TextDocument) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { return; }

    const stats = fileStats.get(uri.toString());
    if (!stats) { return; }

    if (document) {
        const text = document.getText();
        stats.lastKnownHash = hashContent(text);
        stats.lastKnownLength = text.length;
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
        for (const [name] of files) {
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
                lastKnownHash: report.lastKnownHash ?? null,
                lastKnownLength: report.lastKnownLength ?? 0,
                burstStart: null,
                burstAdded: 0,
                burstDeleted: 0,
                recordingDelta: 0,
                events: report.events ?? [],
            });
        }
    } catch { /* no .codetrail folder yet */ }
}

// ---- Recording start/stop bookkeeping ----

function recordingStopped() {
    const now = Date.now();
    // flush open bursts and write per-file recording summaries
    for (const [key, stats] of fileStats) {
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

function recordingStarted(isResume: boolean) {
    const now = Date.now();
    for (const stats of fileStats.values()) {
        stats.lastEditTime = null;
        stats.recordingDelta = 0;
        stats.events.push(makeEvent(isResume ? 'recording-resumed' : 'recording-started', 0));
    }
    // catch changes made while we weren't looking
    for (const document of vscode.workspace.textDocuments) {
        if (document.uri.scheme === 'file') {
            checkForUntrackedChanges(document);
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
        provider.updateStats(getStats(uri));
    }

    // ---- Toggle command ----
    context.subscriptions.push(
        vscode.commands.registerCommand('codetrail.toggleTracking', () => {
            trackingEnabled = !trackingEnabled;

            if (trackingEnabled) {
                activeSinceMs = Date.now();
                recordingStarted(true);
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

    // ---- Load past reports, mark session start ----
    loadReports().then(() => {
        const now = Date.now();
        sessionEvents.push({ time: now, timeIso: new Date(now).toISOString(), type: 'tracking-started' });
        saveSessionLog();

        for (const document of vscode.workspace.textDocuments) {
            if (document.uri.scheme === 'file') {
                checkForUntrackedChanges(document);
            }
        }

        const editor = vscode.window.activeTextEditor;
        if (editor && editor.document.uri.scheme === 'file') {
            refreshPanel(editor.document.uri);
        }
    });

    // ---- Panel follows the active file ----
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            if (editor && editor.document.uri.scheme === 'file') {
                checkForUntrackedChanges(editor.document);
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

            // pause detection — flush the burst that the pause interrupted first
            if (stats.lastEditTime !== null && now - stats.lastEditTime > PAUSE_THRESHOLD_MS) {
                flushBurst(stats);
                stats.pauses++;
                stats.events.push(makeEvent('pause', now - stats.lastEditTime));
            }
            stats.lastEditTime = now;

            for (const change of event.contentChanges) {
                stats.edits++;

                if (change.text.length > 10) {
                    // bulk insert: flush any open burst so ordering stays clean
                    flushBurst(stats);
                    stats.pastes++;
                    stats.events.push(makeEvent('bulk-insert', change.text.length));
                    stats.recordingDelta += change.text.length - change.rangeLength;
                } else {
                    // normal typing/deleting: accumulate into the burst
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

    // ---- Write reports on save (flush burst first so it's included) ----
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